import { h, usd, compact, shortDate, timeChart, donut, rankedBars, dataTable, hideTip } from "./charts.js?v=7";

const el = (id) => document.getElementById(id);
const main = el("main");

// The poller runs every 15 min; an hour without a snapshot means it is stuck (same rule as shared/format.ts).
const STALE_AFTER_MS = 60 * 60 * 1000;
// Matches the default telegram_config.low_balance_threshold.
const LOW_BALANCE = 2;
const RUNS_OUT_SOON_DAYS = 7;
// The forecast date uses HEADLINE_WINDOW; the others give its range.
const FORECAST_WINDOWS = [3, 7, 14, 30];
const HEADLINE_WINDOW = 7;
const FORECAST_CHART_DAYS = 45;
const MODEL_SLOTS = 6;
const TOP_KEYS = 8;
// OpenRouter reports last_used_at as null when a key has no use recorded since the end of 2025.
const USE_RECORDED_SINCE = Date.UTC(2026, 0, 1);
const IDLE_PERIODS = [
  { id: "24h", name: "24 hours", hours: 24 }, { id: "1w", name: "1 week", hours: 168 },
  { id: "1m", name: "1 month", months: 1 }, { id: "3m", name: "3 months", months: 3 },
  { id: "6m", name: "6 months", months: 6 }, { id: "1y", name: "1 year", months: 12 },
];

const state = { days: 30, account: "all", metric: "usage", query: "", idle: "1m" };
let data = null; // { apps, accounts, aggregate, daily, activity }
let modelColor = new Map();
let activityPending = false; // first load only: OpenRouter hasn't answered yet
let keyModels = null; // { dates, keys: [{ account, hash, rows, error }] }
let keyModelsFailed = false;
let openKey = null;
let expanded = new Set(); // accounts whose full key list is showing
const tableViews = new Set(); // cards switched to their table twin

const METRICS = {
  usage: { name: "Spend", fmt: usd, money: true, get: (r) => r.usage },
  requests: { name: "Requests", fmt: compact, money: false, get: (r) => r.requests },
  tokens: { name: "Tokens", fmt: compact, money: false, get: (r) => r.prompt_tokens + r.completion_tokens },
};

const sum = (xs) => xs.reduce((a, b) => a + (b ?? 0), 0);
const accountColor = (name) => `var(--account-${(data.accounts.findIndex((a) => a.name === name) % 2) + 1})`;
/** Last `days` completed days plus today. */
const inRange = (values) => values.slice(-(state.days + 1));
const plural = (n, word) => `${compact(n)} ${word}${n === 1 ? "" : "s"}`;

async function apiGet(path) {
  const res = await fetch(`/api${path}`);
  // An admin page that stops getting live data has lost its session; never mix in demo data.
  if (!demo && showing && (res.status === 403 || res.headers.has("X-Demo"))) {
    showSignIn("Your session ended. Sign in again.");
    throw new Error("session ended");
  }
  if (demo && res.status === 403) showClosed();
  if (!res.ok) throw new Error(`API ${path} -> ${res.status}`);
  return res.json();
}

function ago(iso) {
  if (!iso) return "–";
  const mins = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 60000));
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  if (mins < 48 * 60) return `${Math.floor(mins / 60)}h ago`;
  return `${Math.floor(mins / 1440)}d ago`;
}
const localTime = (iso) =>
  new Date(iso).toLocaleString("en-SG", { timeZone: "Asia/Singapore", dateStyle: "medium", timeStyle: "short" });

// ---- shaping ----

/**
 * Each account's six biggest models (30 days, by the selected measure) get a hue; every other model is
 * still drawn and listed on its own, in grey, since more hues couldn't be told apart. Models in both
 * accounts' top six are placed first so they have the same colour in each. Fills modelColor: account -> model -> colour.
 */
function assignModelColors() {
  const { get } = METRICS[state.metric];
  const tops = (data.activity?.accounts ?? []).map((a) => ({ name: a.name, models: groupTotals(a.rows, "model", get).slice(0, MODEL_SLOTS).map((m) => m.name) }));
  modelColor = new Map(tops.map((t) => [t.name, new Map()]));
  const homes = (m) => tops.filter((t) => t.models.includes(m)).map((t) => modelColor.get(t.name));
  const all = [...new Set(tops.flatMap((t) => t.models))];
  for (const m of [...all.filter((x) => homes(x).length > 1), ...all.filter((x) => homes(x).length === 1)]) {
    const maps = homes(m);
    for (let slot = 1; slot <= MODEL_SLOTS; slot++) {
      const color = `var(--model-${slot})`;
      if (maps.some((map) => [...map.values()].includes(color))) continue;
      maps.forEach((map) => map.set(m, color));
      break;
    }
  }
}

/** One series per model with any activity, biggest first. */
function modelSeries(account, rows, dates, get) {
  const index = new Map(dates.map((d, i) => [d, i]));
  const byModel = new Map();
  for (const r of rows) {
    const i = index.get(r.date);
    if (i === undefined) continue;
    if (!byModel.has(r.model)) byModel.set(r.model, dates.map(() => 0));
    byModel.get(r.model)[i] += get(r);
  }
  return [...byModel]
    .map(([name, values]) => ({ id: name, name, color: modelColor.get(account)?.get(name) ?? "var(--other)", values, value: sum(values) }))
    .filter((m) => m.value > 0)
    .sort((a, b) => b.value - a.value);
}

function groupTotals(rows, key, get) {
  const totals = new Map();
  for (const r of rows) totals.set(r[key], (totals.get(r[key]) ?? 0) + get(r));
  return [...totals].map(([name, value]) => ({ name, value })).filter((r) => r.value > 0).sort((a, b) => b.value - a.value);
}

// ---- building blocks ----

/** Card with a chart and its table twin. `chart` null means there is nothing to draw. */
function card(id, { title, sub, chart, table, empty = "Nothing recorded in this range.", wide }) {
  const body = h("div", { class: "card-body" });
  const btn = h("button", { class: "btn btn-quiet", type: "button", "aria-label": `Show ${title} as a table` }, "Table");
  const paint = () => {
    const asTable = chart && tableViews.has(id);
    body.replaceChildren(!chart ? h("p", { class: "empty" }, empty) : asTable ? table() : chart());
    btn.textContent = asTable ? "Chart" : "Table";
    btn.setAttribute("aria-label", `Show ${title} as a ${asTable ? "chart" : "table"}`);
  };
  btn.addEventListener("click", () => {
    tableViews.has(id) ? tableViews.delete(id) : tableViews.add(id);
    paint();
  });
  paint();
  return h("section", { class: `card${wide ? " wide" : ""}` },
    h("div", { class: "card-head" }, h("div", {}, h("h3", {}, title), sub && h("p", {}, sub)), chart && btn), body);
}

const stat = (label, value, note) =>
  h("div", { class: "stat" }, h("span", {}, label), h("b", {}, value), note && h("small", {}, note));

const legend = (items) =>
  h("div", { class: "legend" }, items.map((i) => h("span", {}, h("i", { style: `background:${i.color}` }), i.name)));

const timeTable = (dates, series, fmt) => () =>
  dataTable(["Day", ...series.map((q) => q.name)],
    dates.map((d, i) => [shortDate(d), ...series.map((q) => (q.values[i] == null ? "–" : fmt(q.values[i])))]).reverse());

/** Highlights one model across every chart in a panel; clicking pins it. */
function linkHighlight(panel) {
  let pinned = null;
  const apply = (k) => {
    panel.classList.toggle("hl", !!k);
    panel.querySelectorAll("[data-k]").forEach((n) => n.classList.toggle("on", n.dataset.k === k));
  };
  const keyOf = (e) => e.target.closest?.(".slice[data-k], .legend-row[data-k]")?.dataset.k;
  panel.addEventListener("pointerover", (e) => apply(keyOf(e) ?? pinned));
  panel.addEventListener("pointerleave", () => apply(pinned));
  panel.addEventListener("focusin", (e) => apply(keyOf(e) ?? pinned));
  panel.addEventListener("click", (e) => {
    const k = keyOf(e);
    if (!k) return;
    pinned = pinned === k ? null : k;
    panel.querySelectorAll(".legend-row").forEach((n) => n.setAttribute("aria-pressed", String(n.dataset.k === pinned)));
    apply(pinned);
  });
}

// ---- overview ----

function overview() {
  const a = data.aggregate;
  const wrap = h("section", { class: "overview", "aria-label": "Both accounts" });
  const daily = data.daily;
  const spend = daily && sum(daily.accounts.flatMap((x) => inRange(x.spend)));
  wrap.append(
    h("div", { class: "hero" },
      h("span", { class: "hero-label" }, "Combined balance"),
      h("b", { class: "hero-value" }, usd(a?.balance)),
      h("div", { class: "stats" },
        stat(`Spent, ${state.days} days`, daily ? usd(spend) : "n/a"),
        stat("Last 24 hours", usd(a?.delta_24h)),
        stat("All-time used", usd(a?.total_usage), a && `of ${usd(a.total_credits)} bought`))));
  if (!daily) {
    wrap.append(card("compare", { title: "Daily spend by account", empty: "Couldn't load daily history." }));
    return wrap;
  }
  const dates = inRange(daily.dates);
  const series = data.accounts.map((acc) => ({
    id: acc.name, name: acc.name, color: accountColor(acc.name),
    values: inRange(daily.accounts.find((x) => x.name === acc.name)?.spend ?? daily.dates.map(() => null)),
  }));
  wrap.append(card("compare", {
    title: "Daily spend by account",
    sub: "Today is still counting",
    chart: () => h("div", {}, legend(series), timeChart({ kind: "lines", dates, series, fmt: usd, height: 220, label: "Daily spend by account", total: true })),
    table: timeTable(dates, series, usd),
  }));
  return wrap;
}

// ---- depletion forecast ----

const DAY = 86400_000;
const sgDate = (t) => new Date(t).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Singapore" });
const sgMonth = (t) => new Date(t).toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "Asia/Singapore" });
// Beyond this, naming a day would claim more precision than the data has.
const EXACT_DATE_DAYS = 60;
const rate = (n) => (n > 0 && n < 0.1 ? `$${n.toFixed(3)}` : usd(n));

/**
 * When the balance reaches zero if spending carries on as it is. Pace is the average of completed UTC
 * days, counting only keys that still exist and are enabled: a deleted key can't spend any more.
 */
function forecast(acc) {
  if (!data.daily) return null;
  const running = [];
  const stopped = [];
  for (const k of data.daily.keys) {
    if (k.account !== acc.name) continue;
    const app = data.apps.find((a) => a.hash === k.hash && a.account === acc.name);
    const live = app && !app.disabled && app.fetched_at >= acc.fetched_at;
    (live ? running : stopped).push({ label: app?.label ?? "Unknown key", spend: k.spend.slice(0, -1) });
  }
  const dates = data.daily.dates.slice(0, -1);
  const account = data.daily.accounts.find((a) => a.name === acc.name)?.spend.slice(0, -1) ?? [];
  // null where the account itself has no reading for that day.
  const perDay = dates.map((_, i) => (account[i] == null ? null : sum(running.map((k) => k.spend[i]))));
  const synced = Date.parse(acc.fetched_at);
  const balance = Math.max(0, acc.balance);

  const windows = FORECAST_WINDOWS.map((n) => {
    const known = perDay.slice(-n).filter((v) => v != null);
    const pace = known.length ? sum(known) / known.length : 0;
    const days = balance === 0 ? 0 : pace > 0 ? balance / pace : Infinity;
    return { n, known: known.length, pace, days, date: Number.isFinite(days) ? synced + days * DAY : null };
  }).filter((w) => w.known === w.n);
  const main = windows.find((w) => w.n === HEADLINE_WINDOW);
  if (!main) return null;

  const recent = perDay.slice(-HEADLINE_WINDOW);
  const recentDates = dates.slice(-HEADLINE_WINDOW);
  const peak = recent.indexOf(Math.max(...recent));
  const recentSum = (k) => sum(k.spend.slice(-HEADLINE_WINDOW));
  const drivers = running.map((k) => ({ label: k.label, value: recentSum(k) })).filter((k) => k.value > 0).sort((a, b) => b.value - a.value);
  const spread = Math.max(...windows.map((w) => w.days)) / Math.min(...windows.map((w) => w.days));
  return {
    ...main, balance, synced, windows, drivers,
    total: sum(recent), from: recentDates[0], to: recentDates.at(-1),
    peak: { date: recentDates[peak], value: recent[peak] },
    stopped: sum(stopped.map(recentSum)),
    soonest: windows.reduce((a, b) => (b.days < a.days ? b : a)),
    // The single biggest day behind the earliest date.
    soonestPeak: (() => {
      const w = windows.reduce((a, b) => (b.days < a.days ? b : a));
      const days = perDay.slice(-w.n);
      const i = days.indexOf(Math.max(...days));
      return { date: dates.slice(-w.n)[i], value: days[i], share: days[i] / (sum(days) || 1) };
    })(),
    latest: windows.reduce((a, b) => (b.days > a.days ? b : a)),
    reliability: balance === 0 ? "High" : spread <= 1.5 ? "High" : spread <= 3 ? "Medium" : "Low",
  };
}

const runOutText = (w) => (w.date == null ? "Not at this pace" : w.days > 365 ? "Over a year away" : w.days > EXACT_DATE_DAYS ? sgMonth(w.date) : sgDate(w.date));
const daysText = (d) => (!Number.isFinite(d) ? "–" : d < 1 ? "under a day" : plural(Math.floor(d), "day"));

function headlineText(fc) {
  if (!fc) return "left";
  if (fc.balance === 0) return "left, already used up";
  if (fc.date == null) return `left, nothing spent in the last ${HEADLINE_WINDOW} days`;
  const early = fc.reliability === "Low" && fc.soonest.n !== fc.n ? `, or as early as ${runOutText(fc.soonest)}` : "";
  return (fc.days > 365 ? "left, over a year at the current pace" : `left, runs out around ${runOutText(fc)}`) + early;
}

/** Plain-language reasons, in the order they feed the result. */
function forecastBasis(fc) {
  const out = [`Balance was ${usd(fc.balance)} at the last sync, ${localTime(fc.synced)} Singapore time.`];
  if (fc.total > 0) {
    out.push(`Keys still running spent ${usd(fc.total)} over ${HEADLINE_WINDOW} full days (${shortDate(fc.from)} to ${shortDate(fc.to)}), or ${rate(fc.pace)} a day. ${usd(fc.balance)} ÷ ${rate(fc.pace)} is about ${daysText(fc.days)}.`);
    const top = fc.drivers.slice(0, 3).map((k) => `${k.label} (${((k.value / fc.total) * 100).toFixed(0)}%)`);
    out.push(`${fc.drivers.length > 3 ? "Most of that came from" : "That came from"} ${top.join(", ")}.`);
    const share = fc.peak.value / fc.total;
    if (share >= 0.4) out.push(`One day, ${shortDate(fc.peak.date)}, was ${(share * 100).toFixed(0)}% of it (${usd(fc.peak.value)}). Without another day like that, the money lasts longer.`);
  } else out.push(`Keys still running spent nothing from ${shortDate(fc.from)} to ${shortDate(fc.to)}, so there is no pace to project.`);
  if (fc.stopped > 0) out.push(`Left out: ${usd(fc.stopped)} spent that week by keys since deleted or disabled.`);
  const why = { High: "All four averages below land close together", Medium: "The averages below differ, so treat the date as approximate", Low: "Spending comes in bursts, so the averages below disagree widely" }[fc.reliability];
  if (fc.balance > 0) out.push(`Reliability is ${fc.reliability.toLowerCase()}. ${why}.`);
  if (fc.soonest.n !== fc.n && fc.soonest.date != null) {
    const p = fc.soonestPeak;
    out.push(`The earliest date, ${runOutText(fc.soonest)}, uses the last ${fc.soonest.n} days${p.share >= 0.4 ? `, where ${shortDate(p.date)} alone cost ${usd(p.value)}. Another day like that would ${p.value >= fc.balance ? "use up the whole balance" : `take ${((p.value / fc.balance) * 100).toFixed(0)}% of the balance`}` : ""}.`);
  }
  out.push("Assumes no top-up and the same keys and workload. A new batch job would bring the date forward.");
  return out;
}

function forecastCard(acc, fc, color) {
  if (!fc) return card(`${acc.name}/forecast`, { title: "Runs out", wide: true, empty: data.daily ? "Needs 7 full days of history to forecast." : "Couldn't load daily history." });
  const range = fc.balance === 0 ? "" : fc.soonest.date == null ? "No recent spending to project"
    : `Range: ${runOutText(fc.soonest)} to ${fc.latest.date == null ? "no end in sight" : runOutText(fc.latest).toLowerCase().startsWith("over") ? "over a year away" : runOutText(fc.latest)}`;

  // 14 days of real balance, then the projection.
  const past = data.daily.dates.slice(-14);
  const actual = data.daily.accounts.find((a) => a.name === acc.name).balance.slice(-14);
  const today = Date.parse(`${past.at(-1)}T00:00:00Z`);
  const ahead = [];
  for (let i = 1; fc.pace > 0 && fc.balance > 0 && i <= FORECAST_CHART_DAYS; i++) {
    const end = today + (i + 1) * DAY;
    const value = Math.max(0, fc.balance - (fc.pace * (end - fc.synced)) / DAY);
    ahead.push({ date: new Date(today + i * DAY).toISOString().slice(0, 10), value });
    if (value === 0) break;
  }
  const dates = [...past, ...ahead.map((a) => a.date)];
  const series = [
    { id: "actual", name: "Balance", color, values: [...actual, ...ahead.map(() => null)] },
    { id: "forecast", name: "Forecast", color, dash: true, values: [...past.map((_, i) => (i === past.length - 1 && ahead.length ? actual[i] : null)), ...ahead.map((a) => a.value)] },
  ];
  const cut = ahead.length === FORECAST_CHART_DAYS && ahead.at(-1).value > 0;

  const windowTable = h("div", { class: "table-wrap" }, h("table", {},
    h("thead", {}, h("tr", {}, ["Based on", "Per day", "Lasts", "Runs out"].map((c) => h("th", { scope: "col" }, c)))),
    h("tbody", {}, fc.windows.map((w) => h("tr", { class: w.n === HEADLINE_WINDOW ? "chosen" : null },
      h("th", { scope: "row" }, `Last ${w.n} days${w.n === HEADLINE_WINDOW ? " (used)" : ""}`),
      h("td", {}, rate(w.pace)), h("td", {}, daysText(w.days)), h("td", {}, runOutText(w)))))));

  const box = card(`${acc.name}/forecast`, {
    title: "Estimated date the balance runs out", sub: `From the last ${HEADLINE_WINDOW} full days, whatever range is selected above`, wide: true,
    chart: () => h("div", { class: "forecast" },
      h("div", { class: "forecast-date" },
        h("b", {}, fc.balance === 0 ? "Already used up" : runOutText(fc)),
        h("span", {}, range), h("span", { class: "badge" }, `${fc.reliability} reliability`)),
      timeChart({ kind: "lines", dates, series, fmt: usd, height: 170, hideNull: true, label: `${acc.name} balance and forecast` }),
      h("p", { class: "forecast-note" }, `Solid is actual, dashed is forecast${cut ? `. Shows the next ${FORECAST_CHART_DAYS} days only` : ""}`)),
    table: timeTable(dates, series, usd),
  });
  box.append(h("div", { class: "basis" }, h("div", {}, h("h4", {}, "Why this date"), h("ul", {}, forecastBasis(fc).map((t) => h("li", {}, t)))), windowTable));
  return box;
}

// ---- spend by key, split by model ----

function keyCard(acc) {
  const color = accountColor(acc.name);
  const days = data.daily?.keys.filter((k) => k.account === acc.name) ?? [];
  const from = data.daily ? inRange(data.daily.dates)[0] : "";
  const rows = data.apps.filter((a) => a.account === acc.name).map((app) => {
    const value = sum(inRange(days.find((k) => k.hash === app.hash)?.spend ?? []));
    const found = keyModels?.keys.find((k) => k.hash === app.hash && k.account === acc.name);
    const used = (found?.rows ?? []).filter((r) => r.date >= from);
    const paid = groupTotals(used, "model", (r) => r.usage);
    // Models called at no cost still count as used.
    const free = [...new Set(used.map((r) => r.model))].filter((m) => !paid.some((p) => p.name === m)).sort().map((name) => ({ name, value: 0 }));
    const models = [...paid, ...free].map((m) => ({ ...m, color: modelColor.get(acc.name)?.get(m.name) ?? "var(--other)" }));
    return { app, name: app.label, value, models, error: keyModelsFailed || found?.error, rest: value - sum(models.map((m) => m.value)) };
  }).filter((r) => r.value > 0).sort((a, b) => b.value - a.value);

  const section = card(`${acc.name}/keys`, {
    title: "Spend by key and model",
    sub: `${plural(rows.length, "active key")}. Select one for its detail`,
    empty: data.daily ? "No key spent anything in this range." : "Couldn't load daily history.",
    chart: rows.length && (() => rankedBars({
      color, fmt: usd,
      rows: rows.map((r) => {
        // Today's spend is in the total, but OpenRouter breaks it down by model only once the day ends.
        const parts = r.models.length && r.rest > Math.max(0.005, r.value * 0.01) ? [...r.models, { name: "Not broken down yet", value: r.rest, color: "var(--axis)" }] : r.models;
        const note = r.models.length ? null : r.error ? "Couldn't load models" : keyModels ? "Models appear once the day ends" : "Loading models…";
        return {
          name: r.name, value: r.value, onclick: () => openDrawer(r.app), segments: parts, note,
          tip: [...parts.slice(0, 12).map((m) => ({ color: m.color, label: m.name, value: usd(m.value) })), { label: `total in ${state.days} days`, value: usd(r.value) }],
        };
      }),
    })),
    table: () => dataTable(["Key", "Model", "Spend"], rows.flatMap((r) => (r.models.length ? r.models.map((m) => [r.name, m.name, usd(m.value)]) : [[r.name, "–", usd(r.value)]]))),
  });
  section.dataset.keyCard = acc.name;
  return section;
}

let keyModelsBusy = false;
/** One call covers every key. It only changes when a UTC day completes, so it isn't refetched per snapshot. */
async function loadKeyModels() {
  const day = data?.daily?.dates.at(-1);
  if (!day || keyModelsBusy || (keyModels?.dates.at(-1) === day && !keyModels.keys.some((k) => k.error))) return;
  keyModelsBusy = true;
  try {
    keyModels = await apiGet("/key-models?days=30");
    keyModelsFailed = false;
  } catch (err) {
    console.error(err);
    keyModelsFailed = !keyModels;
  } finally {
    keyModelsBusy = false;
  }
  if (!data) return;
  for (const box of main.querySelectorAll("[data-key-card]")) {
    const acc = data.accounts.find((a) => a.name === box.dataset.keyCard);
    if (acc) box.replaceWith(keyCard(acc));
  }
  paintKeys();
}

// ---- account panel ----

function accountPanel(acc) {
  const color = accountColor(acc.name);
  const id = (part) => `${acc.name}/${part}`;
  const daily = data.daily?.accounts.find((x) => x.name === acc.name);
  const act = data.activity?.accounts.find((x) => x.name === acc.name);
  const metric = METRICS[state.metric];
  const dates = data.daily ? inRange(data.daily.dates) : [];

  const spend = daily && inRange(daily.spend);
  const spent = spend && sum(spend);
  const fc = forecast(acc);
  const low = acc.balance < LOW_BALANCE;
  const usedPct = acc.total_credits > 0 ? Math.min(100, (acc.total_usage / acc.total_credits) * 100) : 0;

  const panel = h("section", { class: "account", style: `--accent:${color}`, "aria-label": acc.name });
  const head = h("header", { class: "account-head" },
    h("div", { class: "account-title" }, h("h2", {}, h("i", {}), acc.name), low && h("span", { class: "badge crit" }, "⚠ Low balance"),
      fc?.days <= RUNS_OUT_SOON_DAYS && h("span", { class: "badge crit" }, "⚠ Runs out soon")),
    h("div", { class: "account-balance" },
      h("b", {}, usd(acc.balance)),
      h("span", {}, headlineText(fc))),
    h("div", { class: "meter", role: "img", "aria-label": `${usedPct.toFixed(0)}% of purchased credits used` }, h("span", { style: `width:${usedPct}%` })),
    h("p", { class: "meter-note" }, `${usd(acc.total_usage)} used of ${usd(acc.total_credits)} bought (${usedPct.toFixed(0)}%)`));
  // A grid item can only stick within its own row, so the header lives in a track laid over the whole
  // panel and this copy keeps its place in the grid.
  const spacer = head.cloneNode(true);
  spacer.classList.add("head-spacer");
  spacer.setAttribute("aria-hidden", "true");
  panel.append(h("div", { class: "head-track" }, head), spacer);

  const rows = (act?.rows ?? []).filter((r) => r.date >= (inRange(data.activity?.dates ?? [])[0] ?? ""));
  const noActivity = !act || act.error;
  const requests = sum(rows.map((r) => r.requests));
  const prompt = sum(rows.map((r) => r.prompt_tokens));
  const completion = sum(rows.map((r) => r.completion_tokens));
  // Replayed cache hits can report more cached than prompt tokens.
  const cached = Math.min(prompt, sum(rows.map((r) => r.cached_tokens)));
  const reasoning = Math.min(completion, sum(rows.map((r) => r.reasoning_tokens)));
  const activityCost = sum(rows.map((r) => r.usage));
  panel.append(h("div", { class: "stats card" },
    stat(`Spent, ${state.days} days`, spent == null ? "n/a" : usd(spent)),
    stat("Last 24 hours", usd(acc.delta_24h)),
    stat("Requests", noActivity ? "n/a" : compact(requests)),
    stat("Tokens", noActivity ? "n/a" : compact(prompt + completion)),
    stat("Cost per request", requests ? `$${(activityCost / requests).toFixed(activityCost / requests < 0.1 ? 4 : 2)}` : "n/a"),
    stat("Input from cache", prompt ? `${((cached / prompt) * 100).toFixed(0)}%` : "n/a")));

  panel.append(forecastCard(acc, fc, color));

  // Line: balance
  const balance = daily && [{ id: "balance", name: "Balance at end of day", color, values: inRange(daily.balance) }];
  const topup = daily && inRange(daily.topup);
  panel.append(card(id("balance"), {
    title: "Balance", sub: "End of each day; jumps are top-ups",
    empty: "Couldn't load balance history.",
    chart: balance && (() => timeChart({
      kind: "lines", area: true, dates, series: balance, fmt: usd, height: 180, label: `${acc.name} balance`,
      note: (i) => topup[i] > 0 && `Topped up ${usd(topup[i])}`,
    })),
    table: balance && timeTable(dates, [...balance, { name: "Topped up", values: topup }], usd),
  }));

  // Columns + donut: models, sharing one legend
  const activityEmpty = activityPending ? "Loading from OpenRouter…" : noActivity ? "Couldn't load model activity from OpenRouter." : "No model activity in this range.";
  const actDates = data.activity ? inRange(data.activity.dates).slice(0, -1) : [];
  const models = modelSeries(acc.name, rows, actDates, metric.get);
  panel.append(card(id("models-daily"), {
    title: `${metric.name} per day by model`, sub: "Completed days only", empty: activityEmpty,
    chart: models.length && (() => timeChart({ kind: "columns", dates: actDates, series: models, fmt: metric.fmt, money: metric.money, height: 200, label: `${acc.name} ${metric.name} per day by model`, total: true })),
    table: timeTable(actDates, models, metric.fmt),
  }));
  const total = sum(models.map((p) => p.value));
  const share = (v) => { const pct = (v / total) * 100; return pct < 1 ? "<1%" : `${pct.toFixed(0)}%`; };
  // Used, but with nothing to count for this measure (video models report no tokens, for example).
  const silent = [...new Set(rows.map((r) => r.model))].filter((m) => !models.some((p) => p.id === m)).sort();
  panel.append(card(id("models-share"), {
    title: `Model share of ${metric.name.toLowerCase()}`, sub: `${plural(models.length, "model")}, biggest first. Select one to pin it in both charts`, empty: activityEmpty,
    chart: models.length && (() => h("div", {}, h("div", { class: "donut-wrap" },
      donut({ parts: models, fmt: metric.fmt, caption: metric.name.toLowerCase(), label: `${acc.name} model share` }),
      h("div", { class: "legend-list" }, models.map((p) =>
        h("button", { class: "legend-row", type: "button", "data-k": p.id, "aria-pressed": "false" },
          h("i", { style: `background:${p.color}` }), h("span", { title: p.name }, p.name),
          h("b", {}, metric.fmt(p.value)), h("small", {}, share(p.value)))))),
      silent.length > 0 && h("p", { class: "silent" }, `No ${metric.name.toLowerCase()} reported: ${silent.join(", ")}`))),
    table: () => dataTable(["Model", metric.name, "Share"], models.map((m) => [m.name, metric.fmt(m.value), `${((m.value / total) * 100).toFixed(1)}%`])),
  }));

  // Bars: keys, providers, token mix
  panel.append(keyCard(acc));

  // OpenRouter tags providers with a variant ("deepinfra/fp8/flex"); group by the provider itself.
  const providers = groupTotals(rows.map((r) => ({ ...r, provider: r.provider.split("/")[0] })), "provider", metric.get);
  const providerRows = providers.length > 6 ? [...providers.slice(0, 5), { name: `${providers.length - 5} others`, value: sum(providers.slice(5).map((p) => p.value)) }] : providers;
  panel.append(card(id("providers"), {
    title: `${metric.name} by provider`, sub: "Who served the requests", empty: activityEmpty,
    chart: providerRows.length && (() => rankedBars({ color, fmt: metric.fmt, rows: providerRows })),
    table: () => dataTable(["Provider", metric.name], providers.map((p) => [p.name, metric.fmt(p.value)])),
  }));

  const mix = [
    { name: "New input", value: prompt - cached }, { name: "Cached input", value: cached },
    { name: "Output", value: completion - reasoning }, { name: "Reasoning", value: reasoning },
  ];
  panel.append(card(id("tokens"), {
    title: "Token mix", sub: "Image and video models may report no tokens", empty: activityEmpty,
    chart: prompt + completion > 0 && (() => rankedBars({
      color, fmt: compact,
      rows: mix.map((m) => ({ ...m, tip: [{ color, label: `${((m.value / (prompt + completion)) * 100).toFixed(1)}% of tokens`, value: compact(m.value) }] })),
    })),
    table: () => dataTable(["Type", "Tokens"], mix.map((m) => [m.name, m.value.toLocaleString("en-US")])),
  }));

  panel.append(h("section", { class: "card wide keys", "data-account": acc.name }));
  linkHighlight(panel);
  return panel;
}

// ---- key list ----

/** Every model the key used in the last 30 completed days, biggest spend first. */
function keyModelNames(app) {
  const found = keyModels?.keys.find((k) => k.hash === app.hash && k.account === app.account);
  if (keyModelsFailed || found?.error) return "Couldn't load";
  if (!keyModels) return "Loading…";
  const spend = new Map();
  for (const r of found?.rows ?? []) spend.set(r.model, (spend.get(r.model) ?? 0) + r.usage);
  if (!spend.size) return "–";
  return [...spend].sort((a, b) => b[1] - a[1]).map(([m]) => h("span", { title: m }, m.slice(m.indexOf("/") + 1)));
}

function paintKeys() {
  const q = state.query.trim().toLowerCase();
  const latest = data.aggregate?.fetched_at ?? "";
  for (const box of main.querySelectorAll(".keys")) {
    const name = box.dataset.account;
    const meta = new Map((data.activity?.accounts.find((a) => a.name === name)?.keys ?? []).map((k) => [k.hash, k]));
    const accLatest = data.accounts.find((a) => a.name === name)?.fetched_at ?? latest;
    const all = data.apps.filter((a) => a.account === name).sort((a, b) => b.usage - a.usage);
    const hits = q ? all.filter((a) => a.label.toLowerCase().includes(q)) : all;
    const open = q || expanded.has(name);
    const list = open ? hits : hits.slice(0, TOP_KEYS);
    box.replaceChildren(
      h("div", { class: "card-head" }, h("div", {}, h("h3", {}, "All keys"), h("p", {}, q ? `${hits.length} of ${all.length} match` : plural(all.length, "key")))),
      hits.length
        ? h("div", { class: "table-wrap" }, h("table", { class: "key-table" },
            h("thead", {}, h("tr", {}, ["Key", "Models, 30 days", "All time", "24h", "Limit", "Last used"].map((c, i) => h("th", { scope: "col", class: i === 1 ? "models" : null }, c)))),
            h("tbody", {}, list.map((a) => {
              const pct = a.limit ? Math.min(100, (a.usage / a.limit) * 100) : null;
              const level = pct > 90 ? "crit" : pct > 70 ? "warn" : "";
              // Absent from the account's newest snapshot: deleted on OpenRouter.
              const removed = a.fetched_at < accLatest;
              return h("tr", {},
                h("th", { scope: "row" },
                  h("button", { class: "link", type: "button", onclick: () => openDrawer(a) }, a.label.split(/(?<=_)/).flatMap((part) => [part, h("wbr")])),
                  a.disabled && h("span", { class: "badge" }, "Disabled"), removed && h("span", { class: "badge" }, "Removed")),
                h("td", { class: "models" }, keyModelNames(a)),
                h("td", {}, usd(a.usage)),
                h("td", {}, a.delta_24h == null ? "n/a" : a.delta_24h > 0 ? usd(a.delta_24h) : "–"),
                h("td", {}, pct == null ? "None" : h("span", { class: "limit" }, `${level ? "⚠ " : ""}${pct.toFixed(0)}% of ${usd(a.limit)}`, h("span", { class: `mini ${level}` }, h("i", { style: `width:${pct}%` })))),
                h("td", {}, ago(meta.get(a.hash)?.last_used_at)));
            }))))
        : h("p", { class: "empty" }, `No key matches "${state.query.trim()}".`),
      !q && all.length > TOP_KEYS && h("button", {
        class: "btn", type: "button",
        onclick: () => { expanded.has(name) ? expanded.delete(name) : expanded.add(name); paintKeys(); },
      }, open ? "Show fewer" : `Show all ${all.length}`) || "");
  }
}

// ---- unused keys report ----

/**
 * When a key went idle. `exact: false` means it may have been idle for longer than `since`:
 * it was last used before OpenRouter's records begin. A key with no use at all counts from its creation.
 */
function idleSince(meta, app) {
  const created = meta.created_at ? Date.parse(meta.created_at) : null;
  // Snapshots are a cross-check in case OpenRouter's last_used_at lags behind real spend.
  const spend = data.daily?.keys.find((k) => k.hash === meta.hash)?.spend ?? [];
  const lastSpend = spend.findLastIndex((v) => v > 0);
  const seen = Math.max(meta.last_used_at ? Date.parse(meta.last_used_at) : 0, lastSpend >= 0 ? Date.parse(data.daily.dates[lastSpend]) : 0);
  if (seen) return { since: seen, used: true, exact: true };
  if (created != null && (created >= USE_RECORDED_SINCE || app?.usage === 0)) return { since: created, used: false, exact: true };
  return { since: USE_RECORDED_SINCE, used: true, exact: false };
}

function idleCutoff({ hours, months }) {
  if (hours) return Date.now() - hours * 3600_000;
  const d = new Date();
  const day = d.getUTCDate();
  d.setUTCMonth(d.getUTCMonth() - months, 1);
  // Clamp to the target month's length, so 31 Dec minus 6 months is 30 Jun.
  d.setUTCDate(Math.min(day, new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()));
  return d.getTime();
}

const fullDate = (t) => new Date(t).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const lastUsedText = (k) => (!k.exact ? "Before 2026" : k.used ? fullDate(k.since) : "Never");
function idleText(k) {
  const days = Math.floor((Date.now() - k.since) / 86400_000);
  return `${k.exact ? "" : "over "}${days < 1 ? "under a day" : plural(days, "day")}`;
}

function unusedKeys(name) {
  const period = IDLE_PERIODS.find((p) => p.id === state.idle);
  const cutoff = idleCutoff(period);
  const act = data.activity?.accounts.find((a) => a.name === name);
  if (!act || act.keys_error) return null;
  const all = act.keys.map((meta) => {
    const app = data.apps.find((a) => a.hash === meta.hash && a.account === name);
    return { ...idleSince(meta, app), label: app?.label ?? meta.label, created: meta.created_at, app };
  }).sort((a, b) => a.since - b.since);
  return {
    total: all.length,
    idle: all.filter((k) => k.since <= cutoff),
    unsure: all.filter((k) => k.since > cutoff && !k.exact),
  };
}

function downloadIdleCsv(accounts) {
  // A leading apostrophe stops spreadsheets running a label as a formula.
  const cell = (v) => `"${String(v ?? "").replace(/^[=+\-@\t\r]/, "'$&").replaceAll('"', '""')}"`;
  const lines = [["account", "key", "status", "last_used", "created", "all_time_usd", "limit_usd"]];
  for (const { name } of accounts) {
    const r = unusedKeys(name);
    for (const [status, list] of [["unused", r?.idle ?? []], ["unconfirmed", r?.unsure ?? []]]) {
      for (const k of list) lines.push([name, k.label, status, k.exact ? (k.used ? new Date(k.since).toISOString().slice(0, 10) : "never") : "before 2026", k.created?.slice(0, 10), k.app?.usage, k.app?.limit]);
    }
  }
  const url = URL.createObjectURL(new Blob([lines.map((l) => l.map(cell).join(",")).join("\r\n")], { type: "text/csv" }));
  h("a", { href: url, download: `unused-keys-${state.idle}.csv` }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function idleReport(accounts) {
  const section = h("section", { class: "report", "aria-label": "Unused keys" });
  const paint = () => {
    const period = IDLE_PERIODS.find((p) => p.id === state.idle);
    const table = (list) => h("div", { class: "table-wrap" }, h("table", {},
      h("thead", {}, h("tr", {}, ["Key", "Last used", "Idle", "Created", "All time"].map((c) => h("th", { scope: "col" }, c)))),
      h("tbody", {}, list.map((k) => h("tr", {},
        h("th", { scope: "row" }, k.app ? h("button", { class: "link", type: "button", onclick: () => openDrawer(k.app) }, k.label) : k.label),
        h("td", {}, lastUsedText(k)), h("td", {}, idleText(k)),
        h("td", {}, k.created ? fullDate(Date.parse(k.created)) : "–"), h("td", {}, usd(k.app?.usage)))))));
    section.replaceChildren(
      h("div", { class: "report-head" },
        h("div", {}, h("h2", {}, "Unused keys"), h("p", {}, "Keys with no use for the whole period. Keys newer than the period are left out.")),
        h("button", { class: "btn", type: "button", onclick: () => downloadIdleCsv(accounts) }, "Download CSV")),
      h("div", { class: "seg", role: "group", "aria-label": "Unused for" }, IDLE_PERIODS.map((p) =>
        h("button", { type: "button", "aria-pressed": String(p.id === state.idle), onclick: () => { state.idle = p.id; paint(); section.querySelector('[aria-pressed="true"]').focus(); } }, p.name))),
      h("div", { class: "report-grid" }, accounts.map((acc) => {
        const r = unusedKeys(acc.name);
        return h("div", { class: "card" },
          h("div", { class: "card-head" }, h("div", {},
            h("h3", { class: "keyed" }, h("i", { style: `background:${accountColor(acc.name)}` }), acc.name),
            r && h("p", {}, `${r.idle.length} of ${plural(r.total, "key")} unused for ${period.name}`))),
          !r ? h("p", { class: "empty" }, activityPending ? "Loading from OpenRouter…" : "Couldn't load key activity from OpenRouter.")
            : r.idle.length ? table(r.idle) : h("p", { class: "empty" }, r.unsure.length ? `No key is confirmed unused for ${period.name}.` : `No key has been idle for ${period.name}.`),
          r?.unsure.length > 0 && h("div", { class: "unsure" },
            h("p", {}, `${plural(r.unsure.length, "more key")} can't be confirmed: last used before 2026, where OpenRouter's records start.`), table(r.unsure)));
      })));
  };
  paint();
  return section;
}

// ---- key detail ----

const drawer = el("drawer");

function openDrawer(app) {
  openKey = app;
  hideTip();
  paintDrawer();
  if (!drawer.open) drawer.showModal();
}

async function paintDrawer() {
  const app = openKey;
  const color = accountColor(app.account);
  el("drawer-title").textContent = app.label;
  const spend = data.daily?.keys.find((k) => k.hash === app.hash && k.account === app.account)?.spend;
  const values = spend && inRange(spend);
  const dates = data.daily ? inRange(data.daily.dates) : [];
  const series = values && [{ id: "spend", name: "Spend", color, values }];
  const running = values && [{ id: "total", name: "Total in range", color, values: values.map((_, i) => sum(values.slice(0, i + 1))) }];
  const modelsBox = h("div", {}, h("p", { class: "empty" }, "Loading models…"));
  const range = h("div", { class: "seg", role: "group", "aria-label": "Date range" }, [7, 14, 30].map((d) =>
    h("button", { type: "button", "aria-pressed": String(state.days === d), onclick: () => setRange(d) }, `${d} days`)));
  el("drawer-body").replaceChildren(
    h("p", { class: "drawer-account" }, h("i", { style: `background:${color}` }), app.account),
    h("div", { class: "stats" },
      stat("All time", usd(app.usage), app.limit == null ? "No limit" : `Limit ${usd(app.limit)}`),
      stat(`Spent, ${state.days} days`, values ? usd(sum(values)) : "n/a"),
      stat("Last 24 hours", usd(app.delta_24h))),
    range,
    card("drawer/daily", {
      title: "Spend per day", empty: values ? "This key spent nothing in this range." : "Couldn't load daily history.",
      chart: values && sum(values) > 0 && (() => timeChart({ kind: "columns", dates, series, fmt: usd, height: 180, label: `${app.label} spend per day` })),
      table: series && timeTable(dates, series, usd),
    }),
    values && sum(values) > 0 ? card("drawer/total", {
      title: "Running total",
      chart: () => timeChart({ kind: "lines", area: true, dates, series: running, fmt: usd, height: 160, label: `${app.label} running total` }),
      table: timeTable(dates, running, usd),
    }) : "",
    modelsBox);

  const days = state.days;
  const current = () => openKey === app && state.days === days && modelsBox.isConnected;
  try {
    const { models = [] } = await apiGet(`/apps/${encodeURIComponent(app.hash)}/models?days=${days}`);
    if (!current()) return;
    modelsBox.replaceChildren(card("drawer/models", {
      title: "Models used", sub: "Completed days only", empty: "No model activity in this range.",
      chart: models.length && (() => rankedBars({
        color, fmt: usd,
        rows: models.map((m) => ({
          name: m.model, value: m.usage,
          tip: [{ color, label: "spend", value: usd(m.usage) }, { label: "requests", value: compact(m.requests) }, { label: "tokens in", value: compact(m.prompt_tokens) }, { label: "tokens out", value: compact(m.completion_tokens) }],
        })),
      })),
      table: () => dataTable(["Model", "Spend", "Requests", "Tokens in", "Tokens out"], models.map((m) => [m.model, usd(m.usage), compact(m.requests), compact(m.prompt_tokens), compact(m.completion_tokens)])),
    }));
  } catch (err) {
    console.error(err);
    if (current()) modelsBox.replaceChildren(h("p", { class: "empty" }, "Couldn't load the models for this key."));
  }
}

el("drawer-close").addEventListener("click", () => drawer.close());
drawer.addEventListener("click", (e) => e.target === drawer && drawer.close());
drawer.addEventListener("close", () => { openKey = null; hideTip(); });

// ---- render ----

function render() {
  if (!data) return;
  hideTip();
  assignModelColors();
  if (state.account !== "all" && !data.accounts.some((a) => a.name === state.account)) state.account = "all";
  const single = state.account !== "all";
  const accounts = single ? data.accounts.filter((a) => a.name === state.account) : data.accounts;
  el("account-seg").replaceChildren(...["all", ...data.accounts.map((a) => a.name)].map((name) =>
    h("button", { type: "button", "aria-pressed": String(state.account === name), onclick: () => { state.account = name; render(); el("account-seg").querySelector('[aria-pressed="true"]').focus(); } },
      name !== "all" && h("i", { style: `background:${accountColor(name)}` }), name === "all" ? "Both accounts" : name)));
  el("range-seg").querySelectorAll("button").forEach((b) => b.setAttribute("aria-pressed", String(Number(b.dataset.v) === state.days)));
  if (!data.accounts.length) return main.replaceChildren(h("p", { class: "empty" }, "No snapshots yet. The poller writes one every 15 minutes."));
  main.replaceChildren(single ? "" : overview(), h("div", { class: single ? "accounts single" : "accounts" }, accounts.map(accountPanel)), idleReport(accounts));
  paintKeys();
}

function setRange(days) {
  state.days = days;
  render();
  if (openKey) paintDrawer();
}

el("range-seg").addEventListener("click", (e) => e.target.dataset.v && setRange(Number(e.target.dataset.v)));
el("metric").addEventListener("change", (e) => { state.metric = e.target.value; render(); });
el("filter-input").addEventListener("input", (e) => { state.query = e.target.value; if (data) paintKeys(); });

// Account headers stick right under the filter bar, whose height changes when it wraps.
new ResizeObserver(() => {
  const bar = document.querySelector(".filters");
  const height = getComputedStyle(bar).position === "sticky" ? bar.offsetHeight : 0;
  document.documentElement.style.setProperty("--filters-h", `${height}px`);
}).observe(document.querySelector(".filters"));

const isDark = () => (document.documentElement.dataset.theme ?? "dark") === "dark";
const labelTheme = () => (el("theme-btn").textContent = isDark() ? "Light mode" : "Dark mode");
el("theme-btn").addEventListener("click", () => {
  const next = isDark() ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem("theme", next); } catch {}
  labelTheme();
});
labelTheme();

// ---- polling ----

function setStatus(kind, text, title = "") {
  el("conn-dot").className = kind;
  el("conn-label").textContent = text;
  el("conn-label").title = title;
}

function showSync(synced) {
  const stale = synced && Date.now() - Date.parse(synced) > STALE_AFTER_MS;
  if (demo) return setStatus("", "Demo data");
  setStatus(stale ? "warn" : "ok", synced ? `${stale ? "Stale, synced" : "Live, synced"} ${ago(synced)}` : "No data yet", synced ? localTime(synced) : "");
}

let busy = false;
async function refresh() {
  paintAccess();
  if (busy || !showing) return;
  busy = true;
  try {
    const account = await apiGet("/account");
    const synced = account.aggregate?.fetched_at;
    // Everything else only changes with a new snapshot, or is missing because it failed last time.
    if (!data || synced !== data.aggregate?.fetched_at || !data.daily || !data.activity) {
      // OpenRouter can take several seconds, so the first paint doesn't wait for it.
      const activityReq = apiGet("/activity?days=30").catch((err) => (console.error(err), null));
      const [apps, daily] = await Promise.allSettled([apiGet("/apps"), apiGet("/daily?days=30")]);
      if (apps.status === "rejected") throw apps.reason;
      if (daily.status === "rejected") console.error(daily.reason);
      if (!showing) return;
      const before = data && JSON.stringify(data);
      const next = {
        accounts: [...account.accounts].sort((a, b) => a.name.localeCompare(b.name)),
        aggregate: account.aggregate, apps: apps.value.apps ?? [],
        daily: daily.value ?? data?.daily ?? null, activity: data?.activity ?? null,
      };
      const firstLoad = !data;
      if (firstLoad) {
        data = next;
        activityPending = true;
        render();
        showSync(synced);
      }
      const activity = (await activityReq) ?? next.activity;
      activityPending = false;
      if (!showing) return;
      if (firstLoad || JSON.stringify({ ...next, activity }) !== before) {
        data = { ...next, activity };
        render();
        if (openKey) paintDrawer();
      }
    }
    showSync(synced);
    loadKeyModels();
  } catch (err) {
    console.error(err);
    if (showing) setStatus("err", "Offline");
    if (!data && showing) main.replaceChildren(h("p", { class: "empty" }, "Couldn't reach the API. Retrying every minute."));
  } finally {
    busy = false;
  }
}

// ---- sign-in and demo ----

let showing = false; // the dashboard is on screen, live or demo
let demo = false;

function loadGoogle() {
  if (window.google?.accounts?.id) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const script = h("script", { src: "https://accounts.google.com/gsi/client", async: true, onload: resolve, onerror: () => reject(new Error("Google sign-in didn't load")) });
    document.head.append(script);
  });
}

/** Clears the dashboard before showing the sign-in or closed page. */
function leaveDashboard() {
  showing = false;
  data = null;
  keyModels = null;
  if (drawer.open) drawer.close();
  if (el("access").open) el("access").close();
  hideTip();
  document.querySelector(".filters").hidden = true;
  el("access-btn").hidden = true;
  el("signout-btn").hidden = true;
  el("demo-note").hidden = true;
}

function showClosed() {
  leaveDashboard();
  el("signin-btn").hidden = false;
  setStatus("", "Demo closed");
  main.replaceChildren(h("section", { class: "signin card" },
    h("h1", {}, "This demo is closed"),
    h("p", {}, "The owner opens it for a limited time. If you were invited to see it, ask them to open it again.")));
}

/** Only the admin signs in; the server refuses every other account. */
async function showSignIn(message = "") {
  leaveDashboard();
  el("signin-btn").hidden = true;
  setStatus("", "Signed out");
  const note = h("p", { class: "signin-error", role: "alert" }, message);
  main.replaceChildren(h("section", { class: "signin card" },
    h("h1", {}, "Admin sign-in"),
    h("p", {}, "Only the owner's Google account can sign in."),
    h("div", { id: "google-btn" }), note,
    h("button", { class: "btn", type: "button", onclick: start }, "Back")));
  try {
    const [me] = await Promise.all([getMe(), loadGoogle()]);
    if (!el("google-btn")) return;
    if (!me.clientId) throw new Error("GOOGLE_CLIENT_ID is not set");
    google.accounts.id.initialize({
      client_id: me.clientId,
      callback: async ({ credential }) => {
        note.textContent = "";
        const res = await fetch("/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ credential }) }).catch(() => null);
        if (res?.ok) return start();
        note.textContent = res?.status === 403 ? "That account can't sign in. Only the owner can." : "Sign-in didn't work. Try again.";
      },
    });
    google.accounts.id.renderButton(el("google-btn"), { theme: "filled_blue", size: "large", text: "signin_with", width: 260 });
  } catch (err) {
    console.error(err);
    note.textContent = "Google sign-in isn't available right now. Reload to try again.";
  }
}

async function getMe() {
  const res = await fetch("/auth/me");
  if (!res.ok) throw new Error(`/auth/me -> ${res.status}`);
  return res.json();
}

async function start() {
  let me;
  try {
    me = await getMe();
  } catch (err) {
    console.error(err);
    setStatus("err", "Offline");
    main.replaceChildren(h("p", { class: "empty" }, "Couldn't reach the server. Reload to try again."));
    return;
  }
  demo = !me.admin;
  access = demo ? null : { until: me.demoUntil ? Date.parse(me.demoUntil) : null, error: !!me.demoError };
  if (demo && !me.demoOpen) return showClosed();
  showing = true;
  document.querySelector(".filters").hidden = false;
  el("signin-btn").hidden = !demo;
  el("signout-btn").hidden = demo;
  el("signout-btn").title = demo ? "" : `Signed in as ${me.email}`;
  el("demo-note").hidden = !demo;
  el("access-btn").hidden = demo;
  main.replaceChildren(h("p", { class: "empty" }, "Loading usage…"));
  refresh();
}

el("signin-btn").addEventListener("click", () => showSignIn());
el("signout-btn").addEventListener("click", async () => {
  const res = await fetch("/auth/logout", { method: "POST" }).catch(() => null);
  if (!res?.ok) return;
  window.google?.accounts?.id?.disableAutoSelect();
  // A full reload also drops any request still in flight.
  location.reload();
});

// ---- demo access (admin only; the server checks this too) ----

let access = null;

function paintAccess() {
  if (!access) return;
  const open = access.until !== null && access.until > Date.now();
  const when = open ? localTime(new Date(access.until).toISOString()) : "";
  el("access-btn").textContent = access.error ? "Demo access: unknown" : open ? "Demo open" : "Demo closed";
  el("access-btn").title = open ? `Until ${when} Singapore time` : "";
  el("access-state").textContent = access.error
    ? "Couldn't read the setting. Visitors are kept out until it can be read."
    : open ? `Open until ${when} Singapore time` : "Closed. Only you can use the dashboard.";
  el("access-days").textContent = open ? "Extend by" : "Open for";
  el("access-end").hidden = !open && !access.error;
}

async function saveAccess(change) {
  const buttons = el("access").querySelectorAll(".access-body button");
  el("access-error").textContent = "";
  for (const b of buttons) b.disabled = true;
  try {
    const res = await fetch("/auth/demo-access", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(change) });
    if (res.status === 401) return showSignIn("Your session ended. Sign in again.");
    if (res.status === 400) return void (el("access-error").textContent = "Pick an end time in the future, up to a year from now.");
    if (!res.ok) throw new Error(`/auth/demo-access -> ${res.status}`);
    const { demoUntil } = await res.json();
    access = { until: demoUntil ? Date.parse(demoUntil) : null, error: false };
    paintAccess();
  } catch (err) {
    console.error(err);
    el("access-error").textContent = "Couldn't confirm the change. Reload to see the current setting, then try again.";
  } finally {
    for (const b of buttons) b.disabled = false;
  }
}

el("access-btn").addEventListener("click", () => {
  el("access-error").textContent = "";
  paintAccess();
  el("access").showModal();
});
el("access-close").addEventListener("click", () => el("access").close());
el("access").addEventListener("click", (e) => {
  if (e.target === el("access")) el("access").close();
  const { days } = e.target.dataset;
  if (days) saveAccess({ addDays: Number(days) });
});
el("access-end").addEventListener("click", () => saveAccess({ close: true }));
el("access-form").addEventListener("submit", (e) => {
  e.preventDefault();
  // The field has no time zone of its own; the dashboard shows Singapore time.
  saveAccess({ until: `${el("access-until").value}:00+08:00` });
});

start();
setInterval(refresh, 60_000);

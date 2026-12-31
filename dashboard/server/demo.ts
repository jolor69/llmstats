// Made-up data in the same shape as Worker B's API, for signed-in visitors who aren't the admin.
// Nothing here is derived from real usage: accounts, keys, models, providers and amounts are invented.
// Numbers are seeded by date, so they stay the same between requests and roll forward each day.

const DAY_MS = 24 * 60 * 60 * 1000;
const WINDOW = 30;

// model -> [provider, dollars per 1K requests, input tokens per request, output tokens per request]
const MODELS: Record<string, [string, number, number, number]> = {
  "northwind/nova-large": ["northwind", 18, 2400, 700],
  "northwind/nova-mini": ["northwind", 1.6, 1800, 420],
  "bluepeak/summit-chat": ["bluepeak", 6, 2100, 610],
  "bluepeak/summit-vision": ["cloudnest", 42, 900, 1300],
  "lumina/canvas-2": ["lumina", 60, 120, 0],
  "lumina/motion-lite": ["lumina", 210, 0, 0],
  "openfield/meadow-70b": ["cloudnest", 0.9, 1600, 380],
  "openfield/meadow-coder": ["gridhost", 3.2, 5200, 900],
  "echo/speak-3": ["echo", 9, 300, 1500],
};

interface DemoKey {
  hash: string;
  label: string;
  daily: number; // typical dollars per day
  mix: Record<string, number>; // share of spend by model
  limit?: number;
  older: number; // dollars spent before the window
  createdDaysAgo: number;
  idleDays?: number; // set when the key has no recent use
  removed?: boolean;
}
interface DemoAccount {
  name: string;
  credits: number;
  balance: number;
  topup: { daysAgo: number; amount: number };
  keys: DemoKey[];
}

const ACCOUNTS: DemoAccount[] = [
  {
    name: "demo-studio", credits: 120, balance: 34.2, topup: { daysAgo: 16, amount: 25 },
    keys: [
      { hash: "demo-a1", label: "photo-restyler", daily: 0.62, mix: { "lumina/canvas-2": 0.7, "bluepeak/summit-vision": 0.3 }, limit: 60, older: 9, createdDaysAgo: 140 },
      { hash: "demo-a2", label: "story-narrator", daily: 0.34, mix: { "echo/speak-3": 0.55, "northwind/nova-large": 0.45 }, older: 7, createdDaysAgo: 120 },
      { hash: "demo-a3", label: "recipe-helper", daily: 0.18, mix: { "northwind/nova-mini": 0.8, "openfield/meadow-70b": 0.2 }, limit: 25, older: 3, createdDaysAgo: 95 },
      { hash: "demo-a4", label: "promo-clips", daily: 0.27, mix: { "lumina/motion-lite": 0.9, "northwind/nova-mini": 0.1 }, limit: 30, older: 4, createdDaysAgo: 60 },
      { hash: "demo-a5", label: "quiz-maker", daily: 0.06, mix: { "bluepeak/summit-chat": 1 }, older: 1, createdDaysAgo: 200 },
      { hash: "demo-a6", label: "old-prototype", daily: 0, mix: {}, older: 2, createdDaysAgo: 260, idleDays: 215 },
      { hash: "demo-a7", label: "weekend-hack", daily: 0, mix: {}, limit: 5, older: 1, createdDaysAgo: 130, idleDays: 48, removed: true },
    ],
  },
  {
    name: "sample-labs", credits: 80, balance: 5.4, topup: { daysAgo: 9, amount: 10 },
    keys: [
      { hash: "demo-b1", label: "support-bot", daily: 0.58, mix: { "bluepeak/summit-chat": 0.6, "northwind/nova-mini": 0.4 }, older: 12, createdDaysAgo: 180 },
      { hash: "demo-b2", label: "code-reviewer", daily: 0.36, mix: { "openfield/meadow-coder": 0.65, "northwind/nova-large": 0.35 }, limit: 50, older: 8, createdDaysAgo: 150 },
      { hash: "demo-b3", label: "invoice-reader", daily: 0.15, mix: { "bluepeak/summit-vision": 1 }, limit: 16, older: 2, createdDaysAgo: 70 },
      { hash: "demo-b4", label: "meeting-notes", daily: 0.11, mix: { "openfield/meadow-70b": 0.5, "northwind/nova-mini": 0.5 }, older: 2, createdDaysAgo: 110 },
      { hash: "demo-b5", label: "travel-planner", daily: 0.05, mix: { "northwind/nova-mini": 1 }, older: 1, createdDaysAgo: 85 },
      { hash: "demo-b6", label: "staging-test", daily: 0, mix: {}, older: 1, createdDaysAgo: 170, idleDays: 104 },
    ],
  },
];

/** Repeatable pseudo-random number in [0, 1) for a string. */
function random(seed: string): number {
  let x = 2166136261;
  for (let i = 0; i < seed.length; i++) x = Math.imul(x ^ seed.charCodeAt(i), 16777619);
  x = Math.imul(x ^ (x >>> 15), 2246822507);
  x = Math.imul(x ^ (x >>> 13), 3266489909);
  return ((x ^ (x >>> 16)) >>> 0) / 4294967296;
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

/** Everything the endpoints need, for the last 30 full days plus today so far. */
function build(now: number) {
  const synced = Math.floor(now / (15 * 60 * 1000)) * 15 * 60 * 1000;
  const today = Math.floor(synced / DAY_MS) * DAY_MS;
  const elapsed = (synced - today) / DAY_MS;
  const dates = Array.from({ length: WINDOW + 1 }, (_, i) => new Date(today - (WINDOW - i) * DAY_MS).toISOString().slice(0, 10));

  const accounts = ACCOUNTS.map((acc) => {
    const keys = acc.keys.map((key) => {
      const spend = dates.map((d, i) => {
        const weekend = [0, 6].includes(new Date(d).getUTCDay()) ? 0.55 : 1;
        const burst = random(`${key.hash}${d}burst`) > 0.93 ? 2.6 : 1;
        const full = key.daily * weekend * burst * (0.5 + random(key.hash + d));
        return i === WINDOW ? full * elapsed : full;
      });
      return { ...key, spend };
    });
    const spend = dates.map((_, i) => sum(keys.map((k) => k.spend[i])));
    const topup = dates.map((_, i) => (i === WINDOW - acc.topup.daysAgo ? acc.topup.amount : 0));
    const balance = new Array<number>(dates.length);
    balance[WINDOW] = acc.balance;
    for (let i = WINDOW; i > 0; i--) balance[i - 1] = balance[i] + spend[i] - topup[i];
    // Scale the older spend so key totals add up to the account total.
    const scale = Math.max(0, acc.credits - acc.balance - sum(spend)) / sum(keys.map((k) => k.older));
    return { name: acc.name, credits: acc.credits, balanceNow: acc.balance, spend, topup, balance, keys: keys.map((k) => ({ ...k, usage: k.older * scale + sum(k.spend) })) };
  });
  return { dates, accounts, elapsed, fetchedAt: new Date(synced).toISOString(), synced };
}
type Demo = ReturnType<typeof build>;
type BuiltKey = Demo["accounts"][number]["keys"][number];

const last24h = (spend: number[], elapsed: number) => spend[WINDOW] + spend[WINDOW - 1] * (1 - elapsed);

/** Completed days only, like OpenRouter's activity feed. */
function keyRows(key: BuiltKey, dates: string[]) {
  return dates.slice(0, WINDOW).flatMap((date, i) =>
    Object.entries(key.mix).filter(() => key.spend[i] > 0).map(([model, share]) => {
      const [provider, per1k, input, output] = MODELS[model];
      const usage = key.spend[i] * share;
      const requests = Math.max(1, Math.round((usage / per1k) * 1000));
      return {
        date, model, provider, usage, requests,
        prompt_tokens: requests * input,
        completion_tokens: requests * output,
        reasoning_tokens: Math.round(requests * output * 0.25),
        cached_tokens: Math.round(requests * input * 0.3),
      };
    })
  );
}

function clampDays(raw: string | null): number {
  const n = Math.trunc(Number(raw ?? WINDOW));
  return Number.isFinite(n) ? Math.min(WINDOW, Math.max(1, n)) : WINDOW;
}

/** Returns the demo body for an API path, or null when there is no such endpoint. */
export function demoResponse(pathname: string, params: URLSearchParams, now = Date.now()): unknown {
  const demo = build(now);
  const days = clampDays(params.get("days"));
  const tail = <T,>(xs: T[]) => xs.slice(-(days + 1));
  const dates = tail(demo.dates);
  const parts = pathname.split("/").filter(Boolean).slice(1);

  if (pathname === "/api/account") {
    const accounts = demo.accounts.map((a) => ({
      name: a.name, total_credits: a.credits, total_usage: a.credits - a.balanceNow, balance: a.balanceNow,
      fetched_at: demo.fetchedAt, delta_24h: last24h(a.spend, demo.elapsed),
    }));
    const total = (f: "total_credits" | "total_usage" | "balance" | "delta_24h") => sum(accounts.map((a) => a[f]));
    return {
      accounts,
      aggregate: { total_credits: total("total_credits"), total_usage: total("total_usage"), balance: total("balance"), delta_24h: total("delta_24h"), fetched_at: demo.fetchedAt },
    };
  }
  if (pathname === "/api/apps") {
    return {
      apps: demo.accounts.flatMap((a) => a.keys.map((k) => ({
        account: a.name, label: k.label, hash: k.hash, usage: k.usage, limit: k.limit ?? null, disabled: false,
        fetched_at: k.removed ? new Date(demo.synced - 20 * DAY_MS).toISOString() : demo.fetchedAt,
        delta_24h: last24h(k.spend, demo.elapsed),
      }))),
    };
  }
  if (pathname === "/api/daily") {
    return {
      dates,
      accounts: demo.accounts.map((a) => ({ name: a.name, spend: tail(a.spend), balance: tail(a.balance), topup: tail(a.topup) })),
      keys: demo.accounts.flatMap((a) => a.keys.map((k) => ({ account: a.name, hash: k.hash, spend: tail(k.spend) }))),
    };
  }
  if (pathname === "/api/activity") {
    return {
      dates,
      accounts: demo.accounts.map((a) => ({
        name: a.name, error: false, keys_error: false,
        rows: a.keys.flatMap((k) => keyRows(k, demo.dates)).filter((r) => r.date >= dates[0]),
        keys: a.keys.filter((k) => !k.removed).map((k) => ({
          hash: k.hash, label: k.label,
          created_at: new Date(demo.synced - k.createdDaysAgo * DAY_MS).toISOString(),
          last_used_at: new Date(demo.synced - (k.idleDays ?? random(k.hash) * 0.4) * DAY_MS).toISOString(),
        })),
      })),
    };
  }
  const activeKeys = demo.accounts.flatMap((a) => a.keys.map((k) => ({ account: a.name, key: k })));
  if (pathname === "/api/key-models") {
    return {
      dates,
      keys: activeKeys.filter(({ key }) => key.daily > 0).map(({ account, key }) => ({
        account, hash: key.hash, error: false,
        rows: keyRows(key, demo.dates).filter((r) => r.date >= dates[0]).map(({ date, model, usage, requests }) => ({ date, model, usage, requests })),
      })),
    };
  }
  if (parts.length === 3 && parts[0] === "apps" && parts[2] === "models") {
    const found = activeKeys.find(({ key }) => key.hash === decodeURIComponent(parts[1]));
    if (!found) return null;
    const models = new Map<string, { model: string; usage: number; requests: number; prompt_tokens: number; completion_tokens: number }>();
    for (const r of keyRows(found.key, demo.dates)) {
      if (r.date < dates[0]) continue;
      const m = models.get(r.model) ?? { model: r.model, usage: 0, requests: 0, prompt_tokens: 0, completion_tokens: 0 };
      m.usage += r.usage;
      m.requests += r.requests;
      m.prompt_tokens += r.prompt_tokens;
      m.completion_tokens += r.completion_tokens;
      models.set(r.model, m);
    }
    return { hash: found.key.hash, label: found.key.label, account: found.account, days, models: [...models.values()].sort((a, b) => b.usage - a.usage) };
  }
  return null;
}

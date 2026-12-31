// Small dependency-free SVG chart kit: time charts (columns / lines), donut, ranked bars, tooltip.
// Series colours are always CSS variables, so both themes work without a redraw.
// API strings (key labels, model names) only ever go through textContent.

const TIP_ROWS = 12;
const SVG_NS = "http://www.w3.org/2000/svg";

function assign(node, attrs, children) {
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else if (k === "style") node.style.cssText = v;
    else node.setAttribute(k, v === true ? "" : v);
  }
  node.append(...children.flat().filter((c) => c != null && c !== false));
  return node;
}
export const h = (tag, attrs, ...children) => assign(document.createElement(tag), attrs, children);
const s = (tag, attrs, ...children) => assign(document.createElementNS(SVG_NS, tag), attrs, children);

// ---- formatting ----
export function usd(n) {
  if (n == null) return "n/a";
  const abs = Math.abs(n);
  if (abs > 0 && abs < 0.01) return n < 0 ? "-<$0.01" : "<$0.01";
  return `${n < 0 ? "-" : ""}$${abs.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
export function compact(n) {
  if (n == null) return "n/a";
  return n < 10000
    ? Math.round(n).toLocaleString("en-US")
    : n.toLocaleString("en-US", { notation: "compact", maximumFractionDigits: 1 });
}
export const shortDate = (d) =>
  new Date(`${d}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
const longDate = (d) =>
  new Date(`${d}T00:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });

// ---- tooltip ----
const tip = h("div", { class: "tip", "aria-hidden": "true" });
document.body.append(tip);

function showTip(x, y, title, rows, foot) {
  tip.replaceChildren(
    h("div", { class: "tip-title" }, title),
    ...rows.map((r) =>
      h("div", { class: "tip-row" },
        r.color && h("i", { style: `background:${r.color}` }),
        h("b", {}, r.value),
        h("span", {}, r.label))
    ),
    foot ? h("div", { class: "tip-foot" }, foot) : ""
  );
  tip.classList.add("on");
  const { width, height } = tip.getBoundingClientRect();
  const left = x + 16 + width > innerWidth - 8 ? x - 16 - width : x + 16;
  tip.style.left = `${Math.max(8, left)}px`;
  tip.style.top = `${Math.min(innerHeight - height - 8, Math.max(8, y - height / 2))}px`;
}
export function hideTip() {
  tip.classList.remove("on");
}
addEventListener("scroll", hideTip, { passive: true, capture: true });

/** Same tooltip on hover and keyboard focus. */
function tipOn(node, content) {
  node.addEventListener("pointermove", (e) => showTip(e.clientX, e.clientY, ...content()));
  node.addEventListener("pointerleave", hideTip);
  node.addEventListener("focus", () => {
    if (!node.matches(":focus-visible")) return;
    const r = node.getBoundingClientRect();
    showTip(r.left + Math.min(r.width / 2, 240), r.top + r.height / 2, ...content());
  });
  node.addEventListener("blur", hideTip);
}

// ---- table twin ----
export function dataTable(head, rows) {
  return h("div", { class: "table-wrap", tabindex: "0", role: "region", "aria-label": "Data table" },
    h("table", {},
      h("thead", {}, h("tr", {}, head.map((c) => h("th", { scope: "col" }, c)))),
      h("tbody", {}, rows.map((r) => h("tr", {}, r.map((c, i) => (i ? h("td", {}, c) : h("th", { scope: "row" }, c))))))));
}

function niceScale(max) {
  if (!(max > 0)) return { top: 1, ticks: [0, 0.5, 1] };
  const raw = max / 3;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((v) => v >= raw * 0.999);
  const n = Math.ceil((max / step) * 0.9999);
  return { top: n * step, ticks: Array.from({ length: n + 1 }, (_, i) => i * step) };
}
function tickLabels(ticks, money) {
  if (!money) return ticks.map((t) => (t && t < 1 ? String(t) : compact(t)));
  const step = ticks[1] ?? 1;
  const digits = ticks.every((t) => Math.abs(t - Math.round(t)) < 1e-9) ? 0 : step < 0.01 ? 3 : 2;
  return ticks.map((t) => `$${t.toFixed(digits)}`);
}

/** Redraws on width changes so text is never stretched. */
function responsive(host, draw) {
  let last = 0;
  const ro = new ResizeObserver(() => {
    if (!host.isConnected) return ro.disconnect();
    const w = Math.floor(host.clientWidth);
    if (w > 0 && w !== last) draw((last = w));
  });
  ro.observe(host);
}

function columnPath(x, y, w, bottom, rounded) {
  const r = rounded ? Math.min(4, w / 2, bottom - y) : 0;
  return `M${x},${bottom}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${bottom}Z`;
}

/**
 * Shared time axis chart.
 * kind "columns": stacked columns. kind "lines": one or more lines (`area` washes a single one).
 * series: [{ id, name, color, dash?, values: (number|null)[] }]; note(i) adds a tooltip footer for a day.
 */
export function timeChart({ kind, dates, series, fmt, money = true, area = false, height = 210, label, note, total, hideNull = false }) {
  const host = h("div", { class: "chart", style: `height:${height}px` });
  let active = -1;

  responsive(host, (W) => {
    const P = { t: 14, r: kind === "lines" ? 14 : 4, b: 24, l: 46 };
    const plotW = W - P.l - P.r;
    const bottom = height - P.b;
    const plotH = bottom - P.t;
    const n = dates.length;
    const sums = dates.map((_, i) => series.reduce((a, q) => a + (q.values[i] ?? 0), 0));
    const max = kind === "columns" ? Math.max(...sums) : Math.max(0, ...series.flatMap((q) => q.values.map((v) => v ?? 0)));
    const { top, ticks } = niceScale(max);
    const y = (v) => bottom - (Math.max(0, v) / top) * plotH;
    const slot = plotW / n;
    const x = kind === "columns" ? (i) => P.l + slot * (i + 0.5) : (i) => P.l + (n < 2 ? plotW / 2 : (plotW * i) / (n - 1));

    const svg = s("svg", { width: W, height, viewBox: `0 0 ${W} ${height}`, tabindex: "0", role: "img", "aria-label": `${label}. Use the arrow keys to read each day.` });
    const labels = tickLabels(ticks, money);
    ticks.forEach((t, i) => {
      svg.append(
        s("line", { x1: P.l, x2: W - P.r, y1: y(t), y2: y(t), class: i ? "grid" : "axis" }),
        s("text", { x: P.l - 8, y: y(t) + 4, "text-anchor": "end", class: "tick" }, labels[i]));
    });
    const every = Math.max(1, Math.ceil(n / Math.max(2, Math.floor(plotW / 64))));
    dates.forEach((d, i) => {
      if ((n - 1 - i) % every) return;
      const px = x(i);
      const anchor = px + 20 > W ? "end" : "middle";
      svg.append(s("text", { x: anchor === "end" ? W - 1 : px, y: height - 6, "text-anchor": anchor, class: "tick" }, shortDate(d)));
    });

    const cursor = kind === "columns"
      ? s("rect", { y: P.t, width: slot, height: plotH, class: "band", visibility: "hidden" })
      : s("line", { y1: P.t, y2: bottom, class: "cross", visibility: "hidden" });
    svg.append(cursor);
    const dots = [];

    if (kind === "columns") {
      const bw = Math.max(2, Math.min(24, slot * 0.68));
      dates.forEach((_, i) => {
        let acc = 0;
        const parts = series.filter((q) => (q.values[i] ?? 0) > 0);
        const col = s("g", { class: "col", style: `transform-origin:0 ${bottom}px;animation-delay:${i * 12}ms` });
        parts.forEach((q, j) => {
          const y0 = y(acc);
          acc += q.values[i];
          const isTop = j === parts.length - 1;
          // 2px surface gap between segments, taken from the lower one unless it is too thin to spare it.
          const y1 = y(acc) + (isTop || y0 - y(acc) < 4 ? 0 : 2);
          if (y0 - y1 < 0.1) {
            if (parts.length > 1) return;
            col.append(s("path", { d: columnPath(x(i) - bw / 2, bottom - 1, bw, bottom, false), fill: q.color, "data-k": q.id }));
            return;
          }
          col.append(s("path", { d: columnPath(x(i) - bw / 2, y1, bw, y0, isTop), fill: q.color, "data-k": q.id }));
        });
        svg.append(col);
      });
    } else {
      for (const q of series) {
        // Break the line wherever a day is unknown.
        const runs = [];
        q.values.forEach((v, i) => {
          if (v == null) return;
          if (i && q.values[i - 1] != null) runs[runs.length - 1].push(i);
          else runs.push([i]);
        });
        for (const run of runs) {
          const d = run.map((i, j) => `${j ? "L" : "M"}${x(i).toFixed(1)},${y(q.values[i]).toFixed(1)}`).join("");
          if (area) svg.append(s("path", { d: `${d}V${bottom}H${x(run[0])}Z`, fill: q.color, class: "wash" }));
          svg.append(s("path", { d, stroke: q.color, class: q.dash ? "line dash" : "line", pathLength: q.dash ? null : 1, "data-k": q.id }));
        }
        const last = q.values.findLastIndex((v) => v != null);
        if (last >= 0) svg.append(s("circle", { cx: x(last), cy: y(q.values[last]), r: 4, fill: q.color, class: "dot" }));
        const dot = s("circle", { r: 5, fill: q.color, class: "dot", visibility: "hidden" });
        dots.push(dot);
        svg.append(dot);
      }
    }

    const select = (i, cx, cy) => {
      active = i;
      if (kind === "columns") cursor.setAttribute("x", x(i) - slot / 2);
      else {
        cursor.setAttribute("x1", x(i));
        cursor.setAttribute("x2", x(i));
        series.forEach((q, j) => {
          const v = q.values[i];
          dots[j].setAttribute("visibility", v == null ? "hidden" : "visible");
          if (v != null) {
            dots[j].setAttribute("cx", x(i));
            dots[j].setAttribute("cy", y(v));
          }
        });
      }
      cursor.setAttribute("visibility", "visible");
      let rows = series.map((q) => ({ color: q.color, label: q.name, value: q.values[i] == null ? "No data" : fmt(q.values[i]), v: q.values[i] }));
      if (hideNull) rows = rows.filter((r, j) => r.v != null && !(series[j].dash && series.some((q) => !q.dash && q.values[i] != null)));
      if (kind === "columns" && series.length > 1) {
        rows = rows.filter((r) => r.v > 0).sort((a, b) => b.v - a.v);
        // Keep the tooltip on screen; the table lists every value.
        if (rows.length > TIP_ROWS) {
          const rest = rows.splice(TIP_ROWS);
          rows.push({ label: `${rest.length} more, see Table`, value: fmt(rest.reduce((a, r) => a + r.v, 0)) });
        }
      }
      if (total && rows.length !== 1) rows.push({ label: "Total", value: fmt(sums[i]) });
      showTip(cx, cy, longDate(dates[i]), rows, note?.(i));
    };
    const clear = () => {
      cursor.setAttribute("visibility", "hidden");
      dots.forEach((d) => d.setAttribute("visibility", "hidden"));
      hideTip();
    };
    svg.addEventListener("pointermove", (e) => {
      const px = e.clientX - svg.getBoundingClientRect().left;
      const i = kind === "columns" ? Math.floor((px - P.l) / slot) : Math.round(((px - P.l) / plotW) * (n - 1));
      select(Math.max(0, Math.min(n - 1, i)), e.clientX, e.clientY);
    });
    svg.addEventListener("pointerleave", clear);
    svg.addEventListener("blur", clear);
    const byKey = (i) => {
      const r = svg.getBoundingClientRect();
      select(i, r.left + x(i), r.top + P.t + plotH / 2);
    };
    svg.addEventListener("keydown", (e) => {
      const next = { ArrowLeft: active - 1, ArrowRight: active + 1, Home: 0, End: n - 1 }[e.key];
      if (next === undefined) return;
      e.preventDefault();
      byKey(Math.max(0, Math.min(n - 1, next)));
    });
    svg.addEventListener("focus", () => svg.matches(":focus-visible") && byKey(active < 0 ? n - 1 : active));

    host.replaceChildren(svg);
  });
  return host;
}

/** parts: [{ id, name, color, value }]. The hovered slice takes over the centre figure. */
export function donut({ parts, fmt, caption, label }) {
  const total = parts.reduce((a, p) => a + p.value, 0);
  const R = 88, r = 60, C = 100;
  const big = s("text", { x: C, y: C + 2, "text-anchor": "middle", class: "donut-big" }, fmt(total));
  const small = s("text", { x: C, y: C + 22, "text-anchor": "middle", class: "donut-small" }, caption);
  const svg = s("svg", { viewBox: "0 0 200 200", class: "donut", role: "group", "aria-label": label });
  const pt = (a, rad) => `${(C + rad * Math.sin(a)).toFixed(2)},${(C - rad * Math.cos(a)).toFixed(2)}`;
  const visible = parts.filter((p) => p.value > 0);
  let at = 0;
  for (const p of visible) {
    const a0 = (at / total) * 2 * Math.PI;
    at += p.value;
    // A full circle can't be drawn as one arc.
    const a1 = Math.min((at / total) * 2 * Math.PI, a0 + 2 * Math.PI - 1e-3);
    const big180 = a1 - a0 > Math.PI ? 1 : 0;
    const pct = (p.value / total) * 100;
    const share = pct < 0.1 ? "<0.1%" : `${pct.toFixed(1)}%`;
    const slice = s("path", {
      d: `M${pt(a0, R)}A${R},${R} 0 ${big180} 1 ${pt(a1, R)}L${pt(a1, r)}A${r},${r} 0 ${big180} 0 ${pt(a0, r)}Z`,
      fill: p.color, class: visible.length < 2 ? "slice solo" : (a1 - a0) * R < 5 ? "slice thin" : "slice", "data-k": p.id,
      tabindex: "0", role: "img", "aria-label": `${p.name}: ${fmt(p.value)}, ${share}`,
    });
    const on = () => { big.textContent = share; small.textContent = fmt(p.value); };
    const off = () => { big.textContent = fmt(total); small.textContent = caption; };
    slice.addEventListener("pointerenter", on);
    slice.addEventListener("pointerleave", off);
    slice.addEventListener("focus", on);
    slice.addEventListener("blur", off);
    tipOn(slice, () => [p.name, [{ color: p.color, label: `${share} of total`, value: fmt(p.value) }]]);
    svg.append(slice);
  }
  svg.append(big, small);
  return svg;
}

/**
 * rows: [{ name, value, onclick?, tip?: rows, segments?: [{ name, value, color }], note? }], drawn in one colour.
 * With `segments` the bar is split into parts, which are also listed by name underneath.
 */
export function rankedBars({ rows, color, fmt }) {
  const max = Math.max(...rows.map((r) => r.value), 0) || 1;
  return h("div", { class: "bars" }, rows.map((r, i) => {
    const row = h(r.onclick ? "button" : "div", {
      class: "bar-row", type: r.onclick && "button", tabindex: r.onclick ? null : "0", onclick: r.onclick,
      role: r.onclick ? null : "img", "aria-label": [`${r.name}: ${fmt(r.value)}`, ...(r.segments ?? []).map((p) => `${p.name} ${fmt(p.value)}`)].join(", "),
    },
      h("span", { class: "bar-name" }, r.name),
      h("span", { class: "bar-track" },
        h("span", { class: `bar-fill${r.segments?.length ? " split" : ""}`, style: `width:${(r.value / max) * 100}%;${r.segments?.length ? "" : `background:${color};`}animation-delay:${i * 30}ms` },
          (r.segments ?? []).filter((p) => p.value > 0).map((p) => h("i", { "data-k": p.name, style: `flex:${p.value} 1 0;background:${p.color}` })))),
      h("span", { class: "bar-value" }, fmt(r.value)),
      r.segments?.length > 0 && h("span", { class: "bar-parts" }, r.segments.map((p) =>
        h("span", { "data-k": p.name }, h("i", { style: `background:${p.color}` }), p.name.slice(p.name.indexOf("/") + 1), h("b", {}, fmt(p.value))))),
      r.note && h("span", { class: "bar-parts" }, r.note));
    tipOn(row, () => [r.name, r.tip ?? [{ color, label: "", value: fmt(r.value) }]]);
    return row;
  }));
}

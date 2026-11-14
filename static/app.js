// Hugnin Web. Symbols come from the user or Yahoo: inserted with textContent only.
"use strict";

const LABELS = { all: "All", us: "US", "us-tech": "US tech", "us-finance": "US finance", "us-health": "US health",
  "us-consumer": "US consumer", "us-industrial": "US industrial", "us-energy-utilities": "US energy", bist: "Borsa Istanbul", crypto: "Crypto" };
const SIGNAL_CLASS = { OVERSOLD: "badge--good", OVERBOUGHT: "badge--bad", LOW: "", HIGH: "", NEUTRAL: "" };
let state = null;
let sort = { key: "rsi", desc: false };
let selected = null;
let timer = null;

const form = $("#scan");
const fmt = (v, d = 2) => (v == null ? "–" : Number(v).toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d }));
const pct = (v) => (v == null ? "–" : `${v > 0 ? "+" : ""}${fmt(v, 1)} %`);

async function init() {
  const groups = await api("/api/groups");
  const names = ["all", "us", ...Object.keys(groups)];
  $("#groups").replaceChildren(...names.map((name, i) => el("label", { class: "chip" },
    el("input", { type: "radio", name: "group", value: name, checked: name === "us-tech" || undefined }),
    el("span", {}, LABELS[name] || name, el("small", {}, name === "all" ? "" : ` ${name === "us" ? names.slice(2).filter((n) => n.startsWith("us-")).reduce((s, n) => s + groups[n].length, 0) : groups[name].length}`)))));
  render(await api("/api/state"));
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const f = new FormData(form);
  showError("");
  try {
    render(await api("/api/scan", {
      group: f.get("group") || "all", symbols: f.get("symbols").trim(),
      rsi_period: Number(f.get("rsi_period")), oversold: Number(f.get("oversold")), overbought: Number(f.get("overbought")),
    }));
  } catch (error) { showError(error.message); }
});
function showError(text) { const e = $("#error"); e.textContent = text; e.hidden = !text; }

async function poll() {
  try { render(await api("/api/state")); } catch (error) { showError(error.message); }
}

function render(s) {
  state = s;
  clearTimeout(timer);
  const running = s.state === "running";
  $("#go").disabled = running;
  $("#go").textContent = running ? "Scanning…" : "Scan";
  if (running) timer = setTimeout(poll, 800);
  if (s.state === "failed") showError(s.error);
  if (!s.rows.length) return;
  $("#empty").hidden = true;
  $("#result").hidden = false;

  const st = s.settings;
  const when = new Date(s.finished);
  $("#meta").textContent = `${LABELS[st.label] || st.label} · ${s.rows.length} of ${st.count} symbols · RSI ${st.rsi_period} · levels ${st.oversold}/${st.overbought} · ${when.toLocaleString()} · ${s.took} s` +
    (s.missing.length ? ` · no data: ${s.missing.join(", ")}` : "");

  const c = s.summary;
  const stat = (value, label, cls = "") => el("div", { class: `stat ${cls}` }, el("div", { class: "stat__value" }, value), el("div", { class: "stat__label" }, label));
  $("#stats").replaceChildren(
    stat(c.OVERSOLD, `oversold (< ${st.oversold})`, "stat--good"), stat(c.LOW, "low"), stat(c.NEUTRAL, "neutral"),
    stat(c.HIGH, "high"), stat(c.OVERBOUGHT, `overbought (> ${st.overbought})`, "stat--bad"),
    stat(s.new.length, "new signals since last scan"));
  drawMap(s);
  drawTable();
  if (!selected || !s.rows.some((r) => r.symbol === selected)) select(s.rows.reduce((a, b) => (a.rsi < b.rsi ? a : b)).symbol);
}

// RSI map: every symbol as a dot on a 0..100 axis, stacked where they crowd.
function drawMap(s) {
  const { oversold, overbought } = s.settings;
  const map = $("#map");
  const zone = (from, to, cls) => { const z = el("div", { class: `zone ${cls}` }); z.style.left = `${from}%`; z.style.width = `${to - from}%`; return z; };
  const nodes = [zone(0, oversold, "zone--low"), zone(overbought, 100, "zone--high")];
  for (const t of [0, oversold, 50, overbought, 100]) {
    const tick = el("span", { class: "tick" }, String(t));
    tick.style.left = `${t}%`;
    nodes.push(tick);
  }
  const rows = [...s.rows].sort((a, b) => a.rsi - b.rsi);
  const lanes = [];
  const placed = rows.map((r) => {
    let lane = lanes.findIndex((last) => r.rsi - last >= 2.6);
    if (lane < 0) { lane = lanes.length; lanes.push(-99); }
    lanes[lane] = r.rsi;
    return { r, lane };
  });
  const labelled = [];
  for (const { r, lane } of placed) {
    const dot = el("button", { type: "button", class: `dot dot--${r.signal.toLowerCase()}${s.new.includes(r.symbol) ? " dot--new" : ""}`,
      title: `${r.symbol} · RSI ${r.rsi}`, "aria-label": `${r.symbol}, RSI ${r.rsi}`, onclick: () => select(r.symbol) });
    dot.style.left = `${r.rsi}%`;
    dot.style.bottom = `${18 + lane * 11}px`;
    nodes.push(dot);
    // name the signals above their column, unless another name is too close (the table lists them all)
    if ((r.signal === "OVERSOLD" || r.signal === "OVERBOUGHT") && labelled.every((x) => Math.abs(x - r.rsi) > 3.2)) {
      labelled.push(r.rsi);
      const top = Math.max(...placed.filter((p) => Math.abs(p.r.rsi - r.rsi) < 1.4).map((p) => p.lane));
      const label = el("span", { class: "dot__label" }, r.symbol.replace(/\.IS$|-USD$/, ""));
      label.style.left = `${r.rsi}%`;
      label.style.bottom = `${31 + top * 11}px`;
      nodes.push(label);
    }
  }
  map.style.height = `${Math.max(90, 40 + lanes.length * 11)}px`;
  map.replaceChildren(...nodes);
}

function drawTable() {
  const s = state;
  const query = $("#filter").value.trim().toUpperCase();
  const only = $("#signals-only").checked;
  const rows = s.rows.filter((r) => (!query || r.symbol.includes(query)) && (!only || r.signal === "OVERSOLD" || r.signal === "OVERBOUGHT"))
    .sort((a, b) => {
      const x = a[sort.key], y = b[sort.key];
      const cmp = typeof x === "string" ? x.localeCompare(y) : (x ?? -1e9) - (y ?? -1e9);
      return sort.desc ? -cmp : cmp;
    });
  document.querySelectorAll("#table th").forEach((th) => th.setAttribute("aria-sort", th.dataset.sort === sort.key ? (sort.desc ? "descending" : "ascending") : "none"));
  $("#table tbody").replaceChildren(...rows.map((r) => {
    const tr = el("tr", { class: r.symbol === selected ? "selected" : "", onclick: () => select(r.symbol) },
      el("td", { class: "sym" }, r.symbol, s.new.includes(r.symbol) ? el("span", { class: "badge badge--accent new" }, "new") : null),
      el("td", { class: "num" }, fmt(r.price, r.price < 10 ? 3 : 2)),
      el("td", { class: `num ${r.change_pct < 0 ? "down" : r.change_pct > 0 ? "up" : ""}` }, pct(r.change_pct)),
      el("td", {}, rsiBar(r.rsi, s.settings)),
      el("td", {}, el("span", { class: `badge ${SIGNAL_CLASS[r.signal]}` }, r.signal.toLowerCase())),
      el("td", { class: "muted small" }, r.trend.replace("/long-", " · long ").toLowerCase()),
      el("td", { class: "num" }, pct(r.from_52w_high_pct)),
      el("td", { class: "num" }, r.volume_ratio == null ? "–" : `${fmt(r.volume_ratio, 2)}×`));
    return tr;
  }));
}

function rsiBar(value, { oversold, overbought }) {
  const fill = el("span", { class: `rsibar__fill${value < oversold ? " low" : value > overbought ? " high" : ""}` });
  fill.style.width = `${value}%`;
  return el("div", { class: "rsibar" }, el("span", { class: "rsibar__num mono" }, fmt(value, 1)), el("span", { class: "rsibar__track" }, fill));
}

document.querySelectorAll("#table th").forEach((th) => th.addEventListener("click", () => {
  sort = { key: th.dataset.sort, desc: sort.key === th.dataset.sort ? !sort.desc : th.dataset.sort !== "symbol" && th.dataset.sort !== "rsi" };
  drawTable();
}));
$("#filter").addEventListener("input", drawTable);
$("#signals-only").addEventListener("change", drawTable);

async function select(symbol) {
  selected = symbol;
  drawTable();
  const r = state.rows.find((x) => x.symbol === symbol);
  const box = $("#detail");
  box.replaceChildren(el("h2", { class: "detail__sym" }, symbol), el("p", { class: "note" }, "Loading…"));
  try {
    const d = await api(`/api/series/${encodeURIComponent(symbol)}`);
    const rsiValues = d.rsi.filter((x) => x != null);
    box.replaceChildren(
      el("div", { class: "detail__head" },
        el("h2", { class: "detail__sym" }, symbol),
        el("span", { class: `badge ${SIGNAL_CLASS[r.signal]}` }, r.signal.toLowerCase())),
      el("div", { class: "detail__price" }, el("span", { class: "mono big" }, fmt(r.price, r.price < 10 ? 3 : 2)),
        el("span", { class: `mono ${r.change_pct < 0 ? "down" : "up"}` }, pct(r.change_pct))),
      el("p", { class: "section-title" }, `Price · ${d.dates.length} days`),
      sparkline(d.close, { color: "var(--accent)", height: 90 }),
      el("p", { class: "section-title" }, `RSI · ${state.settings.rsi_period} days`),
      rsiChart(rsiValues, d.oversold, d.overbought),
      el("dl", { class: "facts" },
        el("dt", {}, "Trend"), el("dd", {}, r.trend.replace("/long-", " · long-term ").toLowerCase()),
        el("dt", {}, "From 52-week high"), el("dd", {}, pct(r.from_52w_high_pct)),
        el("dt", {}, "Volume vs 20-day average"), el("dd", {}, r.volume_ratio == null ? "–" : `${fmt(r.volume_ratio, 2)}×`),
        el("dt", {}, "Range shown"), el("dd", {}, `${d.dates[0]} → ${d.dates.at(-1)}`)));
  } catch (error) {
    box.replaceChildren(el("h2", { class: "detail__sym" }, symbol), el("p", { class: "error" }, error.message));
  }
}

function rsiChart(values, lo, hi) {
  const wrap = el("div", { class: "rsichart" });
  const band = el("div", { class: "rsichart__band" });
  band.style.bottom = `${lo}%`;
  band.style.height = `${hi - lo}%`;
  wrap.append(band, sparkline(values.concat([]), { color: "var(--text)", height: 90 }));
  // fix the scale to 0..100 by drawing invisible bounds
  const svg = wrap.querySelector("svg");
  const pts = values.map((v, i) => `${((i / (values.length - 1)) * 200).toFixed(1)},${(90 - (v / 100) * 90).toFixed(1)}`).join(" ");
  svg.querySelector("polyline").setAttribute("points", pts);
  return wrap;
}

init().catch((error) => showError(error.message));

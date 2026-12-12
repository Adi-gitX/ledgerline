import type { RunSummary } from "../../src/core/store";
import type { AgentName } from "../../src/core/types";
import { api, RUNS_LIMIT } from "./api";
import { $, h, s, timeAgo } from "./dom";
import type { ECharts, EChartsCoreOption } from "./echarts-setup";
import { TOOL_ORDER, usedSlots } from "./evidence";
import { STAGE_LABEL } from "./graph";
import { icon, type IconName } from "./icons";
import { AGENT_ORDER, replay, type RunView } from "./model";
import { countTo, reducedMotion, token } from "./motion";
import { STATUS_CLASS, statusWord } from "./runs";
import { fmtMs } from "./timeline";

/**
 * The overview. Every figure is read from this browser's stored runs (GET /api/runs and each
 * run's own events, replayed through the same reducer as a live run) or from the run that is
 * open now. Nothing is estimated, and there are no week-over-week deltas because the server
 * keeps runs for a day. Charts are drawn with Apache ECharts, loaded on first use.
 */

/** runId is set when the figures describe a stored run that is not open yet, so the click opens that run first. */
interface Handlers {
  openRun: (id: string) => void;
  openAgent: (agent: AgentName, panel: "trace" | "timeline", runId: string | null) => void;
  openTool: (tool: string, runId: string | null) => void;
  newRun: () => void;
}
let handlers: Handlers;

interface RunPoint {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  status: string;
  receipts: number;
  retries: number;
  rejected: number;
  budget: number | null;
  durationMs: number;
}

const points = new Map<string, RunPoint>();
let runs: RunSummary[] = [];
let range = 14;
let view: RunView | null = null;
/** The newest stored run, replayed, so the hub and agent cards show real work before any run is opened. */
let latest: { id: string; title: string; createdAt: string; view: RunView } | null = null;
/** Why the run list could not be loaded, if it could not. */
let loadError: string | null = null;
let loadingPoints = false;

/** The stored run the overview describes when no run is open, so its buttons open that run. */
export function overviewRunId(): string | null {
  return view?.runId ? null : (latest?.id ?? null);
}

/** The run the hub, agents and budget figure describe: the open one, else the newest stored one. */
function shownView(): RunView | null {
  if (view?.runId) return view;
  return latest?.view ?? null;
}

function sourceLine(): string {
  if (view?.runId) return view.phase === "running" ? "the run in progress" : "the open run";
  if (latest) return `the latest run, ${latest.title} (${timeAgo(latest.createdAt)})`;
  return "";
}

const esc = (t: string): string => t.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
const clock = (iso: string): string => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/* ---------- ECharts loader ---------- */

type EC = typeof import("./echarts-setup")["echarts"];
let ecPromise: Promise<EC> | null = null;
const loadEC = (): Promise<EC> => (ecPromise ??= import("./echarts-setup").then((m) => m.echarts));

function themeColors() {
  return {
    ink: token("--primary"),
    text: token("--ink"),
    ink2: token("--ink-2"),
    muted: token("--muted"),
    rule: token("--rule"),
    panel: token("--panel"),
    teal: token("--teal"),
    purple: token("--purple"),
    idle: token("--bar-idle"),
    idle2: token("--bar-idle-2"),
    track: token("--bar-track"),
    live: token("--live"),
    warn: token("--warn"),
    field: token("--field"),
  };
}

const sans = "Inter Variable, Inter, ui-sans-serif, system-ui, sans-serif";

/* ---------- Figures ---------- */

function kpi(key: string, ic: IconName, label: string, value: number | null | "n/a", unit: string, foot: string, tone: "" | "ok" | "warn" | "bad", info: string): HTMLElement {
  const num = h("b", {});
  if (value === null) num.textContent = "…";
  else if (value === "n/a") num.textContent = "n/a";
  else countTo(num, key, value);
  return h(
    "div",
    { class: "kpi" },
    h("div", { class: "kpi-in" }, h("div", { class: "kpi-l" }, h("span", { class: "kpi-ic" }, icon(ic, 14)), label), h("div", { class: "kpi-v" }, num, unit ? h("span", {}, unit) : null)),
    h("div", { class: "kpi-foot" }, h("span", { class: tone ? `tone-${tone}` : "" }, foot), h("span", { class: "kpi-info", title: info, "aria-label": info, role: "img" }, icon("info", 13))),
  );
}

function renderKpis(): void {
  const today = new Date().toDateString();
  const todayCount = runs.filter((r) => new Date(r.createdAt).toDateString() === today).length;
  const verified = runs.filter((r) => r.rootCause).length;
  const inconclusive = runs.filter((r) => r.status === "inconclusive").length;
  const awaiting = runs.reduce((n, r) => n + r.pendingApprovals, 0);
  const loadedPts = runs.map((r) => points.get(r.id)).filter((p): p is RunPoint => !!p);
  const rejected = loadedPts.reduce((n, p) => n + p.rejected, 0);
  const v = shownView();
  const used = v ? usedSlots(v.evidence) : 0;
  if (loadError && !runs.length) {
    const why = `Run history is unavailable: ${loadError}`;
    $("#kpis").replaceChildren(
      kpi("runs", "history", "Runs", "n/a", "", "Run history unavailable", "bad", why),
      kpi("verified", "pass", "Root causes verified", "n/a", "", "Run history unavailable", "bad", why),
      kpi("rejected", "fail", "Claims not verified", "n/a", "", "Run history unavailable", "bad", why),
      kpi("budget", "receipt", "Tool budget", v?.runId ? used : "n/a", v && v.evidence.budget !== null ? `of ${v.evidence.budget}` : "", v?.runId ? `${plural(v.receiptOrder.length, "receipt")} in the open run` : "No run open", "", "Executed tool calls in the open run against the server's per-run limit."),
    );
    $("#ov-sub").textContent = "The server did not return this browser's runs. Open Run history to retry.";
    return;
  }
  const capped = runs.length >= RUNS_LIMIT;
  $("#kpis").replaceChildren(
    kpi("runs", "history", "Runs", runs.length, capped ? "newest shown" : todayCount ? `${todayCount} today` : "", awaiting ? `${plural(awaiting, "action")} awaiting approval` : "No approvals waiting", awaiting ? "warn" : "", capped ? `The newest ${RUNS_LIMIT} runs from this browser. The server may hold more; the list endpoint returns at most ${RUNS_LIMIT}.` : "Runs started from this browser that the server still holds (up to 24 hours)."),
    kpi("verified", "pass", "Root causes verified", verified, runs.length ? `of ${runs.length}` : "", inconclusive ? `${inconclusive} inconclusive, nothing guessed` : "Every one quotes its receipts", verified ? "ok" : "", "A root cause counts only when every quote and number in it was found in a receipt by the deterministic verifier."),
    kpi("rejected", "fail", "Claims not verified", loadedPts.length || !runs.length ? rejected : null, loadedPts.length ? `in ${plural(loadedPts.length, "run")}` : "", "Caught before they reached a report", rejected ? "bad" : "", "Claims the verifier rejected because a quote, number or deploy id was not in the ledger, plus claims still unsupported in the final round."),
    kpi(
      "budget",
      "receipt",
      "Tool budget",
      v?.runId ? used : 0,
      v && v.evidence.budget !== null ? `of ${v.evidence.budget}` : "",
      v?.runId ? `${plural(v.receiptOrder.length, "receipt")}, ${v.evidence.cached} from cache` : "No runs yet",
      "",
      `Executed tool calls in ${sourceLine() || "a run"} against the server's per-run limit. Cache hits cost nothing.`,
    ),
  );
  $("#ov-sub").textContent = runs.length
    ? `${plural(runs.length, "run")} from this browser, ${verified} with a verified root cause. Every conclusion quotes a hashed tool receipt.`
    : "Every conclusion quotes a hashed tool receipt and passes a deterministic verifier before you see it.";
}

/* ---------- Evidence per run ---------- */

async function loadPoints(): Promise<void> {
  loadingPoints = true;
  try {
    await loadBatches();
  } finally {
    loadingPoints = false;
    renderChart();
  }
}

async function loadBatches(): Promise<void> {
  const want = runs.slice(0, 30).filter((r) => r.status !== "running" && points.get(r.id)?.updatedAt !== r.updatedAt);
  const newest = runs.find((x) => x.status !== "running")?.id;
  for (let i = 0; i < want.length; i += 4) {
    await Promise.all(
      want.slice(i, i + 4).map(async (r) => {
        try {
          const { run } = await api.run(r.id);
          const v = replay(run.events);
          if (r.id === newest) latest = { id: r.id, title: r.title, createdAt: r.createdAt, view: v };
          points.set(r.id, {
            id: r.id,
            title: r.title,
            createdAt: r.createdAt,
            updatedAt: r.updatedAt,
            status: r.status,
            receipts: v.receiptOrder.length,
            retries: v.counters.retries,
            rejected: v.counters.rejected,
            budget: v.evidence.budget,
            durationMs: v.report?.stats.durationMs ?? v.timeline.elapsed,
          });
        } catch {
          // A run that expired between the list and the fetch is simply left out of the chart.
        }
      }),
    );
    renderChart();
    renderKpis();
    renderHub();
    renderAgents();
  }
}

function niceMax(n: number): number {
  if (n <= 4) return 4;
  const step = n <= 20 ? 4 : n <= 40 ? 8 : 20;
  return Math.ceil(n / step) * step;
}

const onScreen = (): boolean => !$("#view-overview").hidden;

let chart: ECharts | null = null;
let chartDirty = false;
let shownPts: RunPoint[] = [];
let focusIdx = -1;

function chartOption(): EChartsCoreOption {
  const c = themeColors();
  const max = niceMax(Math.max(...shownPts.map((p) => Math.max(p.budget ?? 0, p.receipts + p.retries + p.rejected))));
  const on = (i: number) => i === focusIdx;
  const seg = (pick: (p: RunPoint) => number, hotColor: string, coldColor: string, radius: number[]) =>
    shownPts.map((p, i) => ({ value: pick(p), itemStyle: { color: on(i) ? hotColor : coldColor, borderRadius: radius } }));
  const animate = !reducedMotion();
  return {
    animation: animate,
    animationDuration: 520,
    animationEasing: "cubicOut",
    animationDurationUpdate: 220,
    animationEasingUpdate: "cubicOut",
    textStyle: { fontFamily: sans },
    grid: { left: 4, right: 4, top: 12, bottom: 4, containLabel: true },
    aria: {
      enabled: true,
      decal: { show: false },
      label: {
        description: `Evidence per run for the ${plural(shownPts.length, "most recent run")}. ${shownPts
          .map((p) => `${p.title} at ${clock(p.createdAt)}: ${plural(p.receipts, "receipt")}, ${plural(p.retries, "retry", "retries")}, ${plural(p.rejected, "claim")} not verified.`)
          .join(" ")}`,
      },
    },
    tooltip: {
      trigger: "axis",
      axisPointer: { type: "none" },
      backgroundColor: c.panel,
      borderColor: c.rule,
      borderWidth: 1,
      padding: 12,
      className: "ec-tip",
      extraCssText: "border-radius:12px;box-shadow:0 18px 48px -12px rgba(17,17,19,.2),0 2px 8px rgba(17,17,19,.08);",
      textStyle: { color: c.text, fontFamily: sans, fontSize: 12.5 },
      formatter: (params: unknown) => {
        const list = params as { dataIndex: number }[];
        const p = shownPts[list[0]?.dataIndex ?? -1];
        if (!p) return "";
        const row = (cls: string, label: string, n: number) => `<span class="tip-row"><i class="lg ${cls}"></i>${label}<b>${n}</b></span>`;
        const when = new Date(p.createdAt).toLocaleString([], { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
        return `<div class="tip-in"><strong>${esc(p.title)}</strong><span class="tip-sub">${esc(when)}, ${esc(statusWord(p.status))}</span>${row("receipts", "Receipts", p.receipts)}${row("retries", "Retries", p.retries)}${row("rejected", "Not verified", p.rejected)}${p.budget !== null ? `<span class="tip-foot">Budget ${p.budget} tool calls. Click to open.</span>` : ""}</div>`;
      },
    },
    xAxis: {
      type: "category",
      data: shownPts.map((p) => clock(p.createdAt)),
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: {
        color: c.muted,
        fontSize: 10.5,
        margin: 10,
        formatter: (val: string, i: number) => (on(i) ? `{on|${val}}` : val),
        rich: { on: { color: c.text, fontWeight: 600, fontSize: 10.5 } },
      },
    },
    yAxis: {
      type: "value",
      max,
      min: 0,
      interval: max / 4,
      axisLabel: { color: c.muted, fontSize: 10.5 },
      splitLine: { lineStyle: { color: c.rule, type: [3, 4] } },
    },
    series: [
      { name: "Budget", type: "bar", emphasis: { disabled: true }, barWidth: "54%", barMaxWidth: 40, barGap: "-100%", silent: true, z: 1, itemStyle: { color: c.track, borderRadius: [6, 6, 0, 0] }, data: shownPts.map((p) => p.budget ?? 0), animationDelay: (i: number) => i * 24 },
      { name: "Receipts", type: "bar", emphasis: { disabled: true }, stack: "e", barWidth: "54%", barMaxWidth: 40, z: 2, data: seg((p) => p.receipts, c.ink, c.idle, [0, 0, 0, 0]), animationDelay: (i: number) => i * 24 },
      { name: "Retries", type: "bar", emphasis: { disabled: true }, stack: "e", z: 2, data: seg((p) => p.retries, c.teal, c.idle2, [0, 0, 0, 0]), animationDelay: (i: number) => i * 24 + 60 },
      { name: "Not verified", type: "bar", emphasis: { disabled: true }, stack: "e", z: 2, data: seg((p) => p.rejected, c.purple, c.idle2, [4, 4, 0, 0]), animationDelay: (i: number) => i * 24 + 120 },
    ],
  };
}

function setFocus(i: number): void {
  if (i === focusIdx || !chart) return;
  focusIdx = i;
  chart.setOption(chartOption());
}

async function ensureChart(): Promise<ECharts> {
  if (chart) return chart;
  const ec = await loadEC();
  const el = $("#chart-canvas");
  chart = ec.init($("#chart-ec"), null, { renderer: "canvas" });
  chart.on("updateAxisPointer", (e: unknown) => {
    const info = (e as { axesInfo?: { value?: number }[] }).axesInfo?.[0];
    if (info && typeof info.value === "number") setFocus(info.value);
  });
  chart.on("globalout", () => setFocus(defaultFocus()));
  chart.getZr().on("click", (e: { offsetX: number; offsetY: number }) => {
    if (!chart?.containPixel("grid", [e.offsetX, e.offsetY])) return;
    const x = chart.convertFromPixel({ xAxisIndex: 0 }, [e.offsetX, e.offsetY]);
    const p = shownPts[Array.isArray(x) ? (x[0] as number) : (x as number)];
    if (p) handlers.openRun(p.id);
  });
  chart.getZr().on("mousemove", (e: { offsetX: number; offsetY: number }) => {
    el.style.cursor = chart?.containPixel("grid", [e.offsetX, e.offsetY]) ? "pointer" : "";
  });
  // Keyboard: arrows move between runs, Enter opens the focused one.
  el.addEventListener("keydown", (e) => {
    if (!shownPts.length) return;
    let i = focusIdx;
    if (e.key === "ArrowRight") i = Math.min(shownPts.length - 1, i + 1);
    else if (e.key === "ArrowLeft") i = Math.max(0, i - 1);
    else if (e.key === "Home") i = 0;
    else if (e.key === "End") i = shownPts.length - 1;
    else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      const p = shownPts[focusIdx];
      if (p) handlers.openRun(p.id);
      return;
    } else return;
    e.preventDefault();
    setFocus(i);
    chart?.dispatchAction({ type: "showTip", seriesIndex: 1, dataIndex: i });
  });
  el.addEventListener("focus", () => chart?.dispatchAction({ type: "showTip", seriesIndex: 1, dataIndex: Math.max(0, focusIdx) }));
  el.addEventListener("blur", () => chart?.dispatchAction({ type: "hideTip" }));
  new ResizeObserver(() => onScreen() && chart?.resize()).observe(el);
  return chart;
}

function defaultFocus(): number {
  const open = view?.runId ? shownPts.findIndex((p) => p.id === view?.runId) : -1;
  return open >= 0 ? open : shownPts.length - 1;
}

function renderChart(): void {
  shownPts = runs
    .slice(0, range)
    .map((r) => points.get(r.id))
    .filter((p): p is RunPoint => !!p)
    .reverse();
  const empty = $("#chart-empty");
  const canvas = $("#chart-canvas");
  if (!shownPts.length) {
    empty.hidden = false;
    canvas.hidden = true;
    const running = runs.filter((r) => r.status === "running").length;
    $("#chart-empty-text").textContent = loadError
      ? `Could not load the stored runs: ${loadError}`
      : !runs.length
        ? "No runs yet. Each investigation adds a bar: receipts collected, retries and claims that did not verify."
        : loadingPoints
          ? "Loading the stored runs."
          : running === runs.length
            ? `${plural(running, "run")} still running. A bar appears when each one finishes.`
            : "The stored runs could not be read. Refresh Run history to try again.";
    $("#chart-start").hidden = !!runs.length || !!loadError;
    $("#chart-avg").textContent = "";
    return;
  }
  empty.hidden = true;
  canvas.hidden = false;
  focusIdx = defaultFocus();
  // A hidden canvas has no size to draw into; draw when the overview comes back.
  if (!onScreen()) {
    chartDirty = true;
    return;
  }
  chartDirty = false;
  canvas.setAttribute("aria-label", `Evidence per run chart, ${plural(shownPts.length, "run")}. Use the arrow keys to move between runs and Enter to open one.`);
  void ensureChart().then((c) => {
    c.resize();
    c.setOption(chartOption(), { notMerge: false });
  });
  const avg = shownPts.reduce((n, p) => n + p.durationMs, 0) / shownPts.length;
  $("#chart-avg").textContent = `Average wall time ${fmtMs(avg)}`;
  $("#chart-sub").textContent = `The ${shownPts.length === 1 ? "most recent run" : `${shownPts.length} most recent runs`} from this browser. The pale column is the tool budget.`;
}

function renderRange(): void {
  $("#chart-range").replaceChildren(
    ...[7, 14, 30].map((n) => {
      const b = h("button", { class: "seg-btn", type: "button", "aria-pressed": String(n === range) }, `${n} runs`);
      b.addEventListener("click", () => {
        range = n;
        renderRange();
        chart?.clear();
        renderChart();
      });
      return b;
    }),
  );
}

/* ---------- Tool hub ---------- */

function toolState(v: RunView | null, tool: string): { state: "ok" | "warn" | "idle"; calls: number; note: string } {
  if (!v) return { state: "idle", calls: 0, note: "not called" };
  const calls = v.evidence.byTool[tool] ?? 0;
  const failed = v.entries.filter((e) => e.cat === "tool" && e.kind === "bad" && e.title.startsWith(`${tool} failed`)).length;
  const retried = v.timeline.tools.some((t) => t.tool === tool && t.attempts > 1);
  const cached = v.timeline.tools.filter((t) => t.tool === tool && t.cached).length;
  if (failed || retried) return { state: "warn", calls, note: `${plural(calls, "call")}, ${failed ? `${failed} failed` : "retried"}` };
  if (calls || cached) return { state: "ok", calls, note: `${plural(calls, "call")}${cached ? `, ${cached} cached` : ""}` };
  return { state: "idle", calls: 0, note: "not called" };
}

const HUB_C = { x: 50, y: 52 };
const hubPos = (i: number) => {
  const a = -Math.PI / 2 + (i / TOOL_ORDER.length) * Math.PI * 2 + Math.PI / TOOL_ORDER.length;
  return { x: HUB_C.x + Math.cos(a) * 36, y: HUB_C.y + Math.sin(a) * 34 };
};

/** Points along the curved edge from the investigator to a tool, for the flow lines. */
function curve(p: { x: number; y: number }): number[][] {
  const { x: cx, y: cy } = HUB_C;
  const mx = (cx + p.x) / 2 + (p.y - cy) * 0.12;
  const my = (cy + p.y) / 2 - (p.x - cx) * 0.12;
  const out: number[][] = [];
  for (let k = 0; k <= 24; k++) {
    const t = k / 24;
    out.push([(1 - t) * (1 - t) * cx + 2 * (1 - t) * t * mx + t * t * p.x, (1 - t) * (1 - t) * cy + 2 * (1 - t) * t * my + t * t * p.y]);
  }
  return out;
}

let hub: ECharts | null = null;
let hubSig = "";
let hubObserved = false;

async function drawHubLines(states: ("ok" | "warn" | "idle")[], live: boolean): Promise<void> {
  if (!onScreen()) return;
  const sig = `${states.join()}|${live}`;
  if (sig === hubSig && hub) return;
  hubSig = sig;
  const ec = await loadEC();
  const el = $("#hub-canvas");
  if (!hub) {
    hub = ec.init(el, null, { renderer: "canvas" });
    if (!hubObserved) {
      hubObserved = true;
      new ResizeObserver(() => onScreen() && hub?.resize()).observe(el);
    }
  }
  const c = themeColors();
  const moving = !reducedMotion();
  const color = (st: string) => (st === "warn" ? c.warn : st === "ok" ? c.ink2 : c.field);
  hub.setOption(
    {
      animation: false,
      grid: { left: 0, right: 0, top: 0, bottom: 0 },
      xAxis: { type: "value", min: 0, max: 100, show: false },
      yAxis: { type: "value", min: 0, max: 100, show: false, inverse: true },
      series: TOOL_ORDER.map((_, i) => {
        const st = states[i] ?? "idle";
        return {
          type: "lines",
          coordinateSystem: "cartesian2d",
          polyline: true,
          silent: true,
          zlevel: 1,
          lineStyle: { color: color(st), width: 1.25, opacity: st === "idle" ? 0.5 : 0.75, type: st === "idle" ? [3, 4] : "solid" },
          effect: {
            show: moving && st !== "idle",
            period: (live ? 1.6 : 2.6) + i * 0.18,
            trailLength: 0.18,
            symbol: "circle",
            symbolSize: 4,
            color: st === "warn" ? c.warn : c.live,
            loop: true,
          },
          data: [{ coords: curve(hubPos(i)) }],
        };
      }),
    },
    { notMerge: true },
  );
}

function renderHub(): void {
  const box = $("#hub-nodes");
  const tiles: HTMLElement[] = [];
  const states: ("ok" | "warn" | "idle")[] = [];
  let used = 0;
  const v = shownView();
  TOOL_ORDER.forEach((tool, i) => {
    const p = hubPos(i);
    const st = toolState(v, tool);
    states.push(st.state);
    if (st.state !== "idle") used++;
    const tile = h(
      "button",
      { class: `node ${st.state}`, type: "button", style: `left:${p.x}%;top:${p.y}%`, "aria-label": `${tool}: ${st.note}. Shows its receipts.` },
      h("span", { class: "node-tile" }, icon(tool as IconName, 17), st.state === "idle" ? null : h("i", { class: `dot ${st.state}`, "aria-hidden": "true" })),
      h("span", { class: "node-l" }, tool),
      h("span", { class: "node-n" }, st.note),
    );
    tile.addEventListener("click", () => handlers.openTool(tool, overviewRunId()));
    tiles.push(tile);
  });
  const live = v?.phase === "running";
  const core = h(
    "div",
    { class: `core${live ? " live" : ""}`, style: `left:${HUB_C.x}%;top:${HUB_C.y}%` },
    h("span", { class: "core-tile" }, s("svg", { viewBox: "0 0 20 20", "aria-hidden": "true" }, s("path", { d: "M6 4v12M6 5.5h8M6 10h5", class: "mark-ink" }), s("path", { d: "M6 14.5h8", class: "mark-signal" }))),
    h("span", { class: "node-l" }, "Investigator"),
  );
  box.replaceChildren(core, ...tiles);
  void drawHubLines(states, live);
  $("#hub-live").textContent = v?.runId ? `${used} of ${TOOL_ORDER.length} used` : "";
  const src = sourceLine();
  $("#hub-sub").textContent = src ? `Tools called in ${src}. Every result becomes a receipt.` : "Tools the investigator can call. Every result becomes a receipt.";
}

/* ---------- Agents ---------- */

function agentStatus(v: RunView | null, a: AgentName): { word: string; cls: string } {
  if (!v || v.phase === "idle") return { word: "Waiting", cls: "idle" };
  const st = v.agents[a];
  const warnings = v.nodeWarnings[a] + (a === "verifier" ? Object.values(v.rejectedByRound).reduce((n, x) => n + x, 0) : 0) + (a === "guardian" ? v.policy.blocked : 0);
  if (st === "active") return { word: "Running", cls: "ok live" };
  if (st === "failed") return { word: "Failed", cls: "bad" };
  if (st === "done" || st === "warn") return warnings ? { word: "Done with exceptions", cls: "warn" } : { word: "Done", cls: "ok" };
  return { word: v.phase === "running" ? "Queued" : "Not reached", cls: "idle" };
}

function renderAgents(): void {
  const v = shownView();
  const src = sourceLine();
  $("#agents-sub").textContent = src ? `Status and timings from ${src}.` : "Status and timings appear once a run exists.";
  $("#agents").replaceChildren(
    ...AGENT_ORDER.map((a) => {
      const st = agentStatus(v, a);
      const spans = v?.timeline.agents.filter((x) => x.agent === a) ?? [];
      const spent = spans.reduce((n, x) => n + ((x.end ?? v!.timeline.elapsed) - x.start), 0);
      const events = v?.entries.filter((e) => e.agent === a).length ?? 0;
      const note = v?.nodeNotes[a] || "";
      const timeline = h("button", { class: "btn btn-line", type: "button" }, "Timeline");
      timeline.addEventListener("click", () => handlers.openAgent(a, "timeline", overviewRunId()));
      const trace = h("button", { class: "btn primary", type: "button" }, "View trace");
      trace.addEventListener("click", () => handlers.openAgent(a, "trace", overviewRunId()));
      return h(
        "article",
        { class: "agent", "aria-label": `${STAGE_LABEL[a]}, ${st.word}` },
        h("div", { class: "agent-preview" }, h("span", { class: `status-pill ${st.cls}` }, st.word), h("span", { class: "agent-tile" }, icon(a, 20)), note ? h("span", { class: "agent-note" }, note) : h("span", { class: "agent-note muted" }, "No output yet")),
        h("h3", { class: "agent-name" }, h("span", { class: `agent-ic a-${a}` }, icon(a, 13)), STAGE_LABEL[a]),
        h("p", { class: "agent-desc" }, AGENT_DESC[a]),
        h(
          "dl",
          { class: "agent-stats" },
          h("div", {}, h("dt", {}, "Events"), h("dd", {}, String(events))),
          h("div", {}, h("dt", {}, "On the clock"), h("dd", {}, spans.length ? fmtMs(spent) : "0 ms")),
          h("div", {}, h("dt", {}, "Retries"), h("dd", { class: v?.nodeWarnings[a] ? "tone-warn" : "" }, String(v?.nodeWarnings[a] ?? 0))),
        ),
        h("div", { class: "agent-ops" }, timeline, trace),
      );
    }),
  );
}

export const AGENT_DESC: Record<AgentName, string> = {
  planner: "Reads the report and plans the first wave of tool calls.",
  investigator: "Runs the planned tools in parallel and commits every output as a receipt.",
  analyst: "Writes hypotheses that must quote receipts, and asks for more evidence.",
  verifier: "Checks every quote and number against the ledger. Deterministic code.",
  remediator: "Proposes fixes for the verified findings only.",
  guardian: "Sorts each proposal into allowed, needs approval or blocked. Deterministic policy.",
  reporter: "Writes the postmortem from verified claims only.",
};

/* ---------- Entry points ---------- */

export function initOverview(hs: Handlers): void {
  handlers = hs;
  $("#today").textContent = new Date().toLocaleDateString([], { day: "2-digit", month: "short", year: "numeric" });
  renderRange();
  $("#chart-start").addEventListener("click", () => handlers.newRun());
  const scroll = (dir: number) => {
    const box = $("#agents");
    box.scrollBy({ left: dir * Math.max(240, box.clientWidth * 0.8), behavior: reducedMotion() ? "auto" : "smooth" });
  };
  $("#agents-prev").addEventListener("click", () => scroll(-1));
  $("#agents-next").addEventListener("click", () => scroll(1));
  // Charts read their colours from the theme tokens, so they redraw when the theme changes.
  document.addEventListener("themechange", () => {
    hubSig = "";
    if (shownPts.length) renderChart();
    renderHub();
  });
  renderKpis();
  renderChart();
}

export function setOverviewRuns(next: RunSummary[], error: string | null = null): void {
  runs = next;
  loadError = error;
  renderKpis();
  renderChart();
  void loadPoints();
}

/** Called on every paint; only does work while the overview is on screen. */
export function renderOverview(v: RunView, visible: boolean): void {
  view = v;
  if (!visible) {
    // Stop the flow animation while the overview is off screen; it is rebuilt on return.
    if (hub) {
      hub.dispose();
      hub = null;
      hubSig = "";
    }
    return;
  }
  renderKpis();
  renderHub();
  renderAgents();
  if (chartDirty) renderChart();
  chart?.resize();
}

export { STATUS_CLASS };

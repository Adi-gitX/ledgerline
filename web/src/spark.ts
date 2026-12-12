import { h, s } from "./dom";

/**
 * Area sparklines for query_metric receipts. The series is parsed straight from the receipt
 * text the agents saw, so the chart can never show a number the ledger does not contain.
 */
export interface MetricSeries {
  name: string;
  unit: string;
  baseline: number;
  peak: number;
  peakTs: string;
  points: { ts: string; v: number }[];
}

const HEAD_RE = /^metric (\S+) \(([^)]*)\)/;
const SUMMARY_RE = /baseline=(-?[\d.]+) peak=(-?[\d.]+) at (\S+)/;
const POINT_RE = /^(\d{4}-\S+) (-?[\d.]+)$/;

export function parseMetricReceipt(output: string): MetricSeries | null {
  const lines = output.split("\n");
  const head = HEAD_RE.exec(lines[0] ?? "");
  const summary = SUMMARY_RE.exec(lines[1] ?? "");
  if (!head || !summary) return null;
  const points: { ts: string; v: number }[] = [];
  for (const line of lines.slice(2)) {
    const m = POINT_RE.exec(line.trim());
    if (m) points.push({ ts: m[1] as string, v: Number(m[2]) });
  }
  if (points.length < 2) return null;
  return { name: head[1] as string, unit: head[2] as string, baseline: Number(summary[1]), peak: Number(summary[2]), peakTs: summary[3] as string, points };
}

let gradientSeq = 0;
const VW = 260;
const VH = 54;
const PAD = 4;

export function sparkline(m: MetricSeries): HTMLElement {
  const values = m.points.map((p) => p.v);
  const lo = Math.min(...values, m.baseline);
  const hi = Math.max(...values, m.baseline);
  const span = hi - lo || 1;
  const x = (i: number) => PAD + (i / (m.points.length - 1)) * (VW - PAD * 2);
  const y = (v: number) => VH - PAD - ((v - lo) / span) * (VH - PAD * 2);
  const line = m.points.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p.v).toFixed(1)}`).join(" ");
  const area = `${line} L${x(m.points.length - 1).toFixed(1)},${VH} L${x(0).toFixed(1)},${VH} Z`;
  const peakIndex = m.points.findIndex((p) => p.ts === m.peakTs);
  const gid = `spark-${++gradientSeq}`;
  const rising = m.peak > m.baseline * 1.5;

  const svg = s(
    "svg",
    { viewBox: `0 0 ${VW} ${VH}`, class: `spark${rising ? " hot" : ""}`, preserveAspectRatio: "none", role: "img", "aria-label": `${m.name}: baseline ${m.baseline}, peak ${m.peak} ${m.unit} at ${m.peakTs}` },
    s("defs", {}, s("linearGradient", { id: gid, x1: 0, y1: 0, x2: 0, y2: 1 }, s("stop", { offset: "0%", class: "spark-stop-a" }), s("stop", { offset: "100%", class: "spark-stop-b" }))),
    s("line", { x1: PAD, x2: VW - PAD, y1: y(m.baseline), y2: y(m.baseline), class: "spark-base" }),
    s("path", { d: area, fill: `url(#${gid})`, class: "spark-area" }),
    s("path", { d: line, class: "spark-line", pathLength: 100 }),
    peakIndex >= 0 ? s("circle", { cx: x(peakIndex), cy: y(m.points[peakIndex]!.v), r: 3, class: "spark-peak" }) : null,
  );
  return h(
    "div",
    { class: "spark-wrap" },
    svg,
    h("div", { class: "spark-legend" }, h("span", {}, `baseline ${m.baseline}`), h("span", { class: rising ? "hot" : "" }, `peak ${m.peak} ${m.unit}`)),
  );
}

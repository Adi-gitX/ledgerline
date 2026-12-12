import { $, h } from "./dom";
import type { RunView } from "./model";

/**
 * Waterfall of one run: a row per agent step with its tool calls nested underneath, plus
 * markers for retries, repairs, rejections and blocks. Positions come from the server's
 * event clock (ms since the run started), so nothing here is estimated.
 */

export const fmtMs = (ms: number): string => (ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`);

function bar(start: number, end: number, total: number, cls: string, title: string): HTMLElement {
  const left = (start / total) * 100;
  const width = Math.max(0.8, ((end - start) / total) * 100);
  return h("span", { class: `tl-bar ${cls}`, style: `left:${left.toFixed(3)}%;width:${Math.min(width, 100 - left).toFixed(3)}%`, title });
}

export function renderTimeline(v: RunView): void {
  const box = $("#timeline");
  const tl = v.timeline;
  if (!tl.agents.length) {
    box.replaceChildren(h("p", { class: "empty" }, "The timeline fills in as the run streams. Each bar is an agent step or a tool call, placed on the server's clock."));
    return;
  }
  const total = Math.max(tl.elapsed, 1);
  const rows: HTMLElement[] = [];
  tl.agents.forEach((span, i) => {
    const end = span.end ?? tl.elapsed;
    const label = span.round ? `${span.agent} r${span.round}` : span.agent;
    const marks = tl.marks.filter((m) => m.t >= span.start && (span.end === null ? true : m.t <= end) && (i === tl.agents.length - 1 || m.t < (tl.agents[i + 1]?.start ?? Infinity)));
    rows.push(
      h(
        "div",
        { class: "tl-row" },
        h("span", { class: "tl-label" }, label),
        h(
          "div",
          { class: "tl-track" },
          bar(span.start, end, total, `agent${span.end === null && v.phase === "running" ? " live" : ""}`, `${label}: ${fmtMs(end - span.start)}`),
          ...marks.map((m) => h("span", { class: `tl-mark ${m.tone}`, style: `left:${((m.t / total) * 100).toFixed(3)}%`, title: `${m.label} at ${fmtMs(m.t)}` })),
        ),
        h("span", { class: "tl-dur" }, fmtMs(end - span.start)),
      ),
    );
    const tools = tl.tools.filter((t) => t.end >= span.start && (span.end === null || t.end <= end) && (i === tl.agents.length - 1 || t.end < (tl.agents[i + 1]?.start ?? Infinity)));
    for (const t of tools) {
      const meta = t.cached ? "cache hit" : `${fmtMs(t.end - t.start)}${t.attempts > 1 ? `, ${t.attempts} attempts` : ""}`;
      rows.push(
        h(
          "div",
          { class: "tl-row tool" },
          h("span", { class: "tl-label", translate: "no" }, t.tool),
          h("div", { class: "tl-track" }, bar(t.start, t.end, total, `tool${t.cached ? " cached" : ""}${t.attempts > 1 ? " retried" : ""}`, `${t.tool} wrote ${t.receiptId}: ${meta}`)),
          h("span", { class: "tl-dur" }, t.cached ? "cached" : fmtMs(t.end - t.start)),
        ),
      );
    }
  });
  box.replaceChildren(
    h(
      "div",
      { class: "tl-axis", "aria-hidden": "true" },
      h("span", { class: "ax" }, h("span", {}, "0"), h("span", {}, fmtMs(total / 2)), h("span", {}, `${fmtMs(total)}${v.phase === "running" ? " so far" : ""}`)),
    ),
    ...rows,
    h(
      "p",
      { class: "hint tl-note" },
      "Wall clock recorded by the server. With readable pacing on, most of the gap between steps is the pacing delay; tool bars show real execution time, including timeouts and retry backoff.",
    ),
  );
}

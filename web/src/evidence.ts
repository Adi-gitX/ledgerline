import { $, h } from "./dom";
import type { Evidence, RunView } from "./model";

/**
 * The evidence meter: one cell per slot of the run's tool budget, filled in tool order as calls
 * execute. Cells are real calls, never a scaled estimate, so 10 of 24 is ten lit cells.
 */

export const TOOL_ORDER = ["search_logs", "get_deploys", "get_config_diff", "list_metrics", "query_metric", "read_runbook"] as const;

export type Cell = { kind: "tool"; tool: string } | { kind: "failed" } | { kind: "free" };

export const usedSlots = (ev: Evidence): number => Object.values(ev.byTool).reduce((a, b) => a + b, 0) + ev.failed;

/** Known tools first in a fixed order, then any tool the UI does not know yet, then failures, then free slots. */
export function evidenceCells(ev: Evidence): Cell[] {
  const tools = [...TOOL_ORDER.filter((t) => ev.byTool[t]), ...Object.keys(ev.byTool).filter((t) => !(TOOL_ORDER as readonly string[]).includes(t))];
  const cells: Cell[] = [];
  for (const t of tools) for (let i = 0; i < (ev.byTool[t] ?? 0); i++) cells.push({ kind: "tool", tool: t });
  for (let i = 0; i < ev.failed; i++) cells.push({ kind: "failed" });
  const total = Math.max(ev.budget ?? 0, cells.length);
  while (cells.length < total) cells.push({ kind: "free" });
  return cells;
}

/** The sentence under the figure. Built from counts only. */
export function evidenceSummary(ev: Evidence): string {
  const used = usedSlots(ev);
  const parts: string[] = [];
  if (ev.budget !== null) parts.push(used >= ev.budget ? "Budget used up; further calls are refused" : `${ev.budget - used} left in the budget`);
  if (ev.cached) parts.push(`${ev.cached} answered from cache at no cost`);
  if (ev.failed) parts.push(`${ev.failed} failed after running`);
  const s = parts.join(", ");
  return s ? `${s}.` : "";
}

const toneVar = (tool: string): string => {
  const i = (TOOL_ORDER as readonly string[]).indexOf(tool);
  return `var(--tool-${i >= 0 ? i + 1 : 0})`;
};

let hot: string | null = null;
let filter: string | null = null;
let onFilter: (tool: string | null) => void = () => {};

export function onEvidenceFilter(fn: (tool: string | null) => void): void {
  onFilter = fn;
}

export function resetEvidence(): void {
  hot = null;
  filter = null;
}

/** The owner applies the filter to the ledger and re-renders this meter with the shown counts. */
export function setEvidenceFilter(tool: string | null): void {
  filter = tool;
  onFilter(tool);
}

export const evidenceFilter = (): string | null => filter;

export function renderEvidence(v: RunView, shownReceipts?: { shown: number; total: number }): void {
  const box = $("#evidence");
  const ev = v.evidence;
  const used = usedSlots(ev);
  if (!used && !ev.cached) {
    box.replaceChildren(h("p", { class: "muted small ev-empty" }, v.phase === "running" ? "Waiting for the first tool call." : "Tool calls fill this meter as the investigator runs them."));
    return;
  }
  const head = h(
    "div",
    { class: "ev-figure" },
    h("b", {}, String(used)),
    h("span", {}, ev.budget !== null ? ` of ${ev.budget} tool calls` : used === 1 ? " tool call" : " tool calls"),
  );
  const sub = h("p", { class: "ev-sub" });

  const cells = evidenceCells(ev);
  const meter = h("div", {
    class: "ev-cells",
    role: "img",
    style: `--n: ${cells.length}`,
    "aria-label": `${used} of ${ev.budget ?? used} tool calls used. ${TOOL_ORDER.filter((t) => ev.byTool[t])
      .map((t) => `${t} ${ev.byTool[t]}`)
      .join(", ")}${ev.failed ? `, failed ${ev.failed}` : ""}.`,
  });
  for (const c of cells) {
    const cls = c.kind === "tool" ? "cell" : c.kind === "failed" ? "cell failed" : "cell free";
    meter.append(h("i", { class: cls, ...(c.kind === "tool" ? { style: `--c: ${toneVar(c.tool)}`, "data-tool": c.tool } : {}) }));
  }

  const keys = [...TOOL_ORDER.filter((t) => ev.byTool[t]), ...Object.keys(ev.byTool).filter((t) => !(TOOL_ORDER as readonly string[]).includes(t))];
  const legend = h("div", { class: "ev-legend", role: "group", "aria-label": "Filter receipts by tool" });
  for (const t of keys) {
    const b = h(
      "button",
      { class: `ev-key${filter === t ? " on" : ""}`, type: "button", "aria-pressed": String(filter === t), style: `--c: ${toneVar(t)}` },
      h("i", { class: "sw", "aria-hidden": "true" }),
      h("span", { class: "k" }, t),
      h("b", {}, String(ev.byTool[t])),
    ) as HTMLButtonElement;
    const enter = () => {
      hot = t;
      highlight(box, ev, used);
    };
    const leave = () => {
      if (hot !== t) return;
      hot = null;
      highlight(box, ev, used);
    };
    b.addEventListener("pointerenter", enter);
    b.addEventListener("pointerleave", leave);
    b.addEventListener("focus", enter);
    b.addEventListener("blur", leave);
    b.addEventListener("click", () => setEvidenceFilter(filter === t ? null : t));
    legend.append(b);
  }
  if (ev.failed) legend.append(h("div", { class: "ev-key static", style: "--c: var(--bad)" }, h("i", { class: "sw", "aria-hidden": "true" }), h("span", { class: "k" }, "failed"), h("b", {}, String(ev.failed))));

  const parts: HTMLElement[] = [head, sub, meter, legend];
  if (filter) {
    const counts = shownReceipts ? `Showing ${shownReceipts.shown} of ${shownReceipts.total} receipts` : "Filtered";
    const all = h("button", { class: "btn-line small", type: "button" }, "Show all receipts");
    all.addEventListener("click", () => setEvidenceFilter(null));
    parts.push(h("div", { class: "ev-foot" }, h("span", {}, `${counts}, from ${filter}.`), all));
  }
  // Keep keyboard focus on the same legend key across the re-render.
  const focused = (document.activeElement as HTMLElement | null)?.closest(".ev-key")?.querySelector(".k")?.textContent ?? null;
  box.replaceChildren(...parts);
  if (focused) [...box.querySelectorAll<HTMLButtonElement>("button.ev-key")].find((b) => b.querySelector(".k")?.textContent === focused)?.focus();
  highlight(box, ev, used);
}

/** Lights the hovered or filtered tool's cells and dims the rest, in place, so the pointer never loses its target. */
function highlight(box: HTMLElement, ev: Evidence, used: number): void {
  const focus = hot ?? filter;
  for (const cell of box.querySelectorAll<HTMLElement>(".cell:not(.free)")) cell.classList.toggle("dim", !!focus && cell.dataset.tool !== focus);
  const sub = box.querySelector(".ev-sub");
  if (sub) sub.textContent = focus ? `${focus}: ${ev.byTool[focus] ?? 0} of ${used} calls.` : evidenceSummary(ev);
}

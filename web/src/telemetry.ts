import { $, h } from "./dom";
import { usedSlots } from "./evidence";
import type { RunView } from "./model";

/**
 * Run telemetry with a hierarchy: four measures that describe the investigation, then the
 * exceptions, which stay muted at zero and step forward in amber or red when they happen.
 * Every figure is a counter the reducer keeps from events; the tests hold them to the report.
 */

interface Measure {
  key: string;
  label: string;
  /** Singular form for exceptions, so a count of one reads naturally. */
  one?: string;
  value: (v: RunView) => number;
  unit?: (v: RunView) => string;
  tone?: (n: number) => "" | "warn" | "bad" | "ok";
}

const PRIMARY: Measure[] = [
  { key: "tools", label: "Tool calls", value: (v) => usedSlots(v.evidence), unit: (v) => (v.evidence.budget === null ? "" : `of ${v.evidence.budget}`) },
  { key: "receipts", label: "Receipts", value: (v) => v.receiptOrder.length },
  { key: "verified", label: "Claims verified", value: (v) => v.verified, tone: (n) => (n ? "ok" : "") },
  {
    key: "rejected",
    label: "Not verified",
    value: (v) => v.counters.rejected,
    unit: (v) => {
      const rejected = Object.values(v.rejectedByRound).reduce((a, b) => a + b, 0);
      const unsupported = Math.max(0, v.counters.rejected - rejected);
      return v.counters.rejected ? `${rejected} rejected, ${unsupported} unsupported` : "";
    },
    tone: (n) => (n ? "bad" : ""),
  },
];
const EXCEPTIONS: Measure[] = [
  { key: "cached", label: "cache hits", one: "cache hit", value: (v) => v.counters.cached },
  { key: "retries", label: "retries", one: "retry", value: (v) => v.counters.retries, tone: (n) => (n ? "warn" : "") },
  { key: "repairs", label: "schema repairs", one: "schema repair", value: (v) => v.counters.repairs, tone: (n) => (n ? "warn" : "") },
  { key: "quarantined", label: "quarantined lines", one: "quarantined line", value: (v) => v.counters.quarantined + v.inputQuarantined, tone: (n) => (n ? "bad" : "") },
  { key: "blocked", label: "actions blocked", one: "action blocked", value: (v) => v.counters.blocked, tone: (n) => (n ? "bad" : "") },
];

let cells: Record<string, { root: HTMLElement; num: HTMLElement; unit?: HTMLElement; word?: Text }> | null = null;

function build(): void {
  cells = {};
  const primary = PRIMARY.map((m) => {
    const num = h("span", { class: "fig-n" }, "0");
    const unit = h("span", { class: "fig-u" });
    const root = h("div", { class: "fig" }, h("span", { class: "fig-l" }, m.label), h("span", { class: "fig-v" }, num, unit));
    cells![m.key] = { root, num, unit };
    return root;
  });
  const exceptions = EXCEPTIONS.map((m) => {
    const num = h("b", {}, "0");
    const word = document.createTextNode(` ${m.label}`);
    const root = h("li", { class: "exc" }, num, word);
    cells![m.key] = { root, num, word };
    return root;
  });
  $("#counters").replaceChildren(h("div", { class: "figs" }, ...primary), h("ul", { class: "excs", "aria-label": "Exceptions" }, ...exceptions));
}

export function renderTelemetry(v: RunView): void {
  if (!cells) build();
  for (const m of [...PRIMARY, ...EXCEPTIONS]) {
    const cell = cells![m.key]!;
    const n = m.value(v);
    const text = String(n);
    if (cell.num.textContent !== text) cell.num.textContent = text;
    if (cell.unit) cell.unit.textContent = m.unit ? m.unit(v) : "";
    if (cell.word) cell.word.textContent = ` ${n === 1 && m.one ? m.one : m.label}`;
    const tone = m.tone?.(n) ?? "";
    cell.root.className = `${cell.root.tagName === "LI" ? "exc" : "fig"}${tone ? ` ${tone}` : ""}${n === 0 ? " zero" : ""}`;
  }
}

import type { ToolArgs } from "../../src/core/types";
import { copyTextButton } from "./copy";
import { $, h } from "./dom";
import { icon } from "./icons";
import { setInspectorTab } from "./inspector";
import type { ReceiptView, RunView, VerdictView } from "./model";
import { parseMetricReceipt, sparkline } from "./spark";
import { toast } from "./toast";

/**
 * The receipt ledger under Evidence. One row per receipt; opening it shows what produced it
 * (tool, arguments, timing, attempts), which claims cite it and how the verifier judged them,
 * and the exact output the agents saw. Cited quotes are highlighted in place.
 */

interface Row {
  root: HTMLElement;
  use: HTMLElement;
  citedBy: HTMLElement;
  pre: HTMLElement;
  toggle: HTMLButtonElement;
}

const rows = new Map<string, Row>();
let receipts: Record<string, ReceiptView> = {};
let toolFilter: string | null = null;

export function resetLedger(): void {
  rows.clear();
  receipts = {};
  toolFilter = null;
  $("#receipts").replaceChildren(h("p", { class: "muted" }, "No receipts yet. Each tool call the investigator makes is stored here under a content hash."));
}

const fmtArgs = (args: ToolArgs): string =>
  Object.entries(args)
    .map(([k, v]) => `${k}=${v}`)
    .join(", ") || "none";

/** Which verdicts cite a receipt, and how. */
function citations(id: string, verdicts: Record<string, VerdictView>): { id: string; status: VerdictView["status"]; ok: boolean }[] {
  const out: { id: string; status: VerdictView["status"]; ok: boolean }[] = [];
  for (const v of Object.values(verdicts)) {
    const checks = v.checks.filter((c) => c.receiptId === id);
    if (checks.length) out.push({ id: v.hypothesisId, status: v.status, ok: checks.every((c) => c.ok) });
  }
  return out;
}

function setOpen(row: Row, open: boolean): void {
  row.root.classList.toggle("open", open);
  row.toggle.setAttribute("aria-expanded", String(open));
  (row.root.querySelector(".receipt-body") as HTMLElement).hidden = !open;
}

function build(r: ReceiptView): Row {
  const use = h("span", { class: "use" });
  const toggle = h(
    "button",
    { class: "receipt-row", type: "button", "aria-expanded": "false", "aria-controls": `rb-${r.id}` },
    icon("chevron", 12),
    h("code", { translate: "no" }, r.id),
    h("span", { class: "tool" }, r.tool),
    use,
  ) as HTMLButtonElement;
  const citedBy = h("dd", {});
  const pre = h("pre", {}, r.output);
  const meta = r.durationMs || r.attempts ? `${r.durationMs} ms${r.attempts > 1 ? `, ${r.attempts} attempts` : ""}` : "served from cache";
  const body = h(
    "div",
    { class: "receipt-body", id: `rb-${r.id}`, hidden: true },
    h(
      "dl",
      { class: "facts" },
      h("dt", {}, "Arguments"),
      h("dd", {}, h("code", {}, fmtArgs(r.args))),
      h("dt", {}, "Committed"),
      h("dd", {}, `+${(r.t / 1000).toFixed(2)}s, ${meta}`),
      h("dt", {}, "Output"),
      h("dd", {}, `${r.lines} line${r.lines === 1 ? "" : "s"}${r.quarantined ? `, ${r.quarantined} quarantined as possible prompt injection` : ""}`),
      h("dt", {}, "Cited by"),
      citedBy,
      h("dt", {}, "Address"),
      h("dd", {}, "sha-256 of tool, arguments and output; the id is its first 10 hex digits"),
    ),
    r.tool === "query_metric" ? sparkFor(r.output) : null,
    pre,
    h("div", { class: "row" }, copyTextButton("Copy output", () => r.output), copyTextButton("Copy id", () => r.id)),
  );
  const root = h("div", { class: "receipt", id: `rcpt-${r.id}`, "data-tool": r.tool }, toggle, body);
  const row = { root, use, citedBy, pre, toggle };
  toggle.addEventListener("click", () => setOpen(row, !root.classList.contains("open")));
  return row;
}

function sparkFor(output: string): HTMLElement | null {
  const series = parseMetricReceipt(output);
  return series ? sparkline(series) : null;
}

function updateUse(row: Row, r: ReceiptView, verdicts: Record<string, VerdictView>): void {
  const cites = citations(r.id, verdicts);
  const verified = cites.some((c) => c.status === "verified" && c.ok);
  const rejected = cites.some((c) => c.status !== "verified");
  const label = r.quarantined ? `${r.quarantined} quarantined` : verified ? "backs a verified claim" : rejected ? "cited by a rejected claim" : cites.length ? "cited" : "";
  row.use.textContent = label;
  row.use.className = `use${r.quarantined ? " q" : verified ? " verified" : rejected ? " rejected" : ""}`;
  row.citedBy.replaceChildren(
    ...(cites.length
      ? cites.flatMap((c, i) => [i ? ", " : "", h("span", { class: c.status === "verified" ? "status ok" : c.status === "rejected" ? "status bad" : "status warn" }, `${c.id} ${c.status}`)])
      : ["no claim yet"]),
  );
}

export function renderLedger(v: RunView): void {
  receipts = v.receipts;
  const box = $("#receipts");
  if (!rows.size && v.receiptOrder.length) box.replaceChildren();
  for (const id of v.receiptOrder) {
    const r = v.receipts[id] as ReceiptView;
    let row = rows.get(id);
    if (!row) {
      row = build(r);
      rows.set(id, row);
      row.root.hidden = !!toolFilter && r.tool !== toolFilter;
      box.append(row.root);
    }
    updateUse(row, r, v.verdicts);
  }
}

/** Shows only one tool's receipts, or all of them; returns how many are visible. */
export function filterLedger(tool: string | null): { shown: number; total: number } {
  toolFilter = tool;
  return ledgerCounts();
}

export function ledgerCounts(): { shown: number; total: number } {
  let shown = 0;
  for (const row of rows.values()) {
    row.root.hidden = !!toolFilter && row.root.dataset.tool !== toolFilter;
    if (!row.root.hidden) shown++;
  }
  return { shown, total: rows.size };
}

const reduced = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Opens a receipt in the Evidence tab and highlights the cited quote, or explains why it cannot. */
export function focusReceipt(id: string, quote: string): void {
  const row = rows.get(id);
  const r = receipts[id];
  if (!row || !r) {
    toast({ tone: "warn", message: `Receipt ${id} does not exist in this run's ledger. A citation to it cannot pass the verifier.` });
    return;
  }
  setInspectorTab("evidence", { reveal: true });
  row.root.hidden = false;
  const norm = (s: string) => s.replace(/\s+/g, " ");
  const idx = quote ? r.output.indexOf(quote) : -1;
  if (idx >= 0) row.pre.replaceChildren(r.output.slice(0, idx), h("mark", {}, quote), r.output.slice(idx + quote.length));
  else if (quote) {
    // The verifier matches with whitespace normalized; fall back to a line match.
    const line = r.output.split("\n").find((l) => norm(l).includes(norm(quote).trim()));
    if (line) {
      const i = r.output.indexOf(line);
      row.pre.replaceChildren(r.output.slice(0, i), h("mark", {}, line), r.output.slice(i + line.length));
    } else row.pre.replaceChildren(r.output);
  } else row.pre.replaceChildren(r.output);
  setOpen(row, true);
  row.root.classList.remove("flash");
  void row.root.offsetWidth;
  row.root.classList.add("flash");
  const behavior = reduced() ? "auto" : "smooth";
  requestAnimationFrame(() => {
    row.root.scrollIntoView({ behavior, block: "start" });
    row.pre.querySelector("mark")?.scrollIntoView({ behavior, block: "nearest" });
    row.toggle.focus({ preventScroll: true });
  });
}

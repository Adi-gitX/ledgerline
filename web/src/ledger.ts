import { $, h } from "./dom";
import { toast } from "./toast";
import type { ReceiptView, RunView } from "./model";
import { parseMetricReceipt, sparkline } from "./spark";

let shown = new Set<string>();
let receipts: Record<string, ReceiptView> = {};
let toolFilter: string | null = null;

export function resetLedger(): void {
  shown = new Set();
  receipts = {};
  toolFilter = null;
  $("#receipts").replaceChildren(h("p", { class: "muted small" }, "No receipts yet."));
}

function sparkFor(output: string): HTMLElement | null {
  const series = parseMetricReceipt(output);
  return series ? sparkline(series) : null;
}

export function renderLedger(v: RunView): void {
  receipts = v.receipts;
  const box = $("#receipts");
  if (!shown.size && v.receiptOrder.length) box.replaceChildren();
  for (const id of v.receiptOrder) {
    if (shown.has(id)) continue;
    shown.add(id);
    const r = v.receipts[id] as ReceiptView;
    const card = h(
      "div",
      { class: "receipt", id: `rcpt-${r.id}`, "data-tool": r.tool, tabindex: "0", role: "button", "aria-expanded": "false" },
      h("div", { class: "rh" }, h("code", {}, r.id), h("span", { class: "tool" }, r.tool), r.quarantined ? h("span", { class: "q" }, `${r.quarantined} quarantined`) : null),
      r.tool === "query_metric" ? sparkFor(r.output) : null,
      h("pre", {}, r.output),
    );
    const toggle = () => {
      card.classList.toggle("open");
      card.setAttribute("aria-expanded", String(card.classList.contains("open")));
    };
    card.addEventListener("click", (e) => {
      if ((e.target as HTMLElement).closest("pre")) return;
      toggle();
    });
    card.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        toggle();
      }
    });
    card.hidden = !!toolFilter && r.tool !== toolFilter;
    box.append(card);
  }
}

/** Shows only one tool's receipts, or all of them; returns how many are visible. */
export function filterLedger(tool: string | null): { shown: number; total: number } {
  toolFilter = tool;
  return ledgerCounts();
}

export function ledgerCounts(): { shown: number; total: number } {
  const cards = [...document.querySelectorAll<HTMLElement>("#receipts .receipt")];
  for (const c of cards) c.hidden = !!toolFilter && c.dataset.tool !== toolFilter;
  return { shown: cards.filter((c) => !c.hidden).length, total: cards.length };
}

/** Opens a receipt and highlights the cited quote, or explains why it cannot. */
export function focusReceipt(id: string, quote: string): void {
  const card = document.getElementById(`rcpt-${id}`);
  const r = receipts[id];
  if (!card || !r) {
    toast({ tone: "warn", message: `Receipt ${id} does not exist in this run's ledger. That is exactly why the verifier rejected it.` });
    return;
  }
  card.hidden = false;
  const pre = card.querySelector("pre") as HTMLElement;
  const norm = (s: string) => s.replace(/\s+/g, " ");
  const idx = r.output.indexOf(quote);
  if (idx >= 0) pre.replaceChildren(r.output.slice(0, idx), h("mark", {}, quote), r.output.slice(idx + quote.length));
  else {
    // The verifier matches with whitespace normalized; fall back to a line match.
    const line = r.output.split("\n").find((l) => norm(l).includes(norm(quote).trim()));
    if (line) {
      const i = r.output.indexOf(line);
      pre.replaceChildren(r.output.slice(0, i), h("mark", {}, line), r.output.slice(i + line.length));
    } else pre.replaceChildren(r.output);
  }
  card.classList.add("open", "flash");
  card.setAttribute("aria-expanded", "true");
  card.scrollIntoView({ behavior: "smooth", block: "center" });
  card.querySelector("mark")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  setTimeout(() => card.classList.remove("flash"), 1600);
}

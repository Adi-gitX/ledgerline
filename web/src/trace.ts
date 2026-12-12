import type { EvidenceCheck } from "../../src/core/types";
import { $, type Child, h } from "./dom";
import type { RunView, TraceEntry } from "./model";

let rendered = 0;
let citeHandler: (id: string, quote: string) => void = () => {};

export function onCite(fn: (id: string, quote: string) => void): void {
  citeHandler = fn;
}

export function citeButton(id: string, quote: string): HTMLElement {
  const b = h("button", { class: "cite", type: "button", title: "Open this receipt and highlight the quote" }, id);
  b.addEventListener("click", () => citeHandler(id, quote));
  return b;
}

function checkList(checks: EvidenceCheck[]): HTMLElement {
  return h(
    "ul",
    { class: "checks" },
    ...checks.map((c) =>
      h(
        "li",
        { class: c.ok ? "ok" : "bad" },
        h("span", { class: "mark" }, c.ok ? "pass" : "fail"),
        citeButton(c.receiptId, c.quote),
        h("q", {}, c.quote.length > 140 ? c.quote.slice(0, 140) + "..." : c.quote),
        c.reason ? h("em", {}, c.reason) : null,
      ),
    ),
  );
}

function entryNode(e: TraceEntry): HTMLElement {
  const body: Child[] = [];
  if (e.why) body.push(h("div", { class: "why" }, e.why));
  if (e.detail) body.push(h("details", {}, h("summary", {}, e.detail.summary), h("pre", {}, e.detail.content)));
  if (e.danger) body.push(h("pre", { class: "danger" }, e.danger.join("\n")));
  if (e.checks) body.push(checkList(e.checks));
  if (e.notes?.length) body.push(h("ul", { class: "notes" }, ...e.notes.map((n) => h("li", {}, n))));
  if (e.ingest) {
    const s = e.ingest;
    const facts = [
      `service ${s.service} (${s.serviceSource})`,
      `incident start ${s.startedAt} (${s.startedAtSource})`,
      `${s.continuationLines} stack trace lines folded, ${s.inferredLevels} levels inferred, ${s.inheritedTimestamps} timestamps inherited`,
      s.assignedDeployIds.length ? `deploy ids assigned: ${s.assignedDeployIds.join(", ")}` : "",
      `${s.metricPoints} metric points, runbook ${s.runbook ? "provided" : "not provided"}`,
    ].filter(Boolean);
    body.push(h("ul", { class: "ingest" }, ...facts.map((f) => h("li", {}, f)), ...s.warnings.map((w) => h("li", { class: "w" }, w))));
  }
  return h("li", { class: `ev ${e.kind}` }, h("div", { class: "ev-head" }, h("span", { class: `badge a-${e.agent}` }, e.agent), h("span", { class: "ev-title" }, e.title)), ...body);
}

/** Appends entries the list has not shown yet. The model only ever appends, so this stays incremental. */
export function renderTrace(v: RunView): void {
  const list = $("#trace");
  if (v.entries.length < rendered) resetTrace();
  if (rendered === 0 && v.entries.length) list.replaceChildren();
  const stick = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
  for (; rendered < v.entries.length; rendered++) list.append(entryNode(v.entries[rendered] as TraceEntry));
  if (stick) list.scrollTop = list.scrollHeight;
}

export function resetTrace(message?: string): void {
  rendered = 0;
  $("#trace").replaceChildren(...(message ? [h("li", { class: "empty" }, message)] : []));
}

export function traceNotice(kind: "warn" | "bad" | "info", title: string, lines: string[] = []): void {
  const li = entryNode({ agent: "sys", kind, title, ...(lines.length ? { notes: lines } : {}) });
  $("#trace").append(li);
  li.scrollIntoView({ block: "nearest" });
}

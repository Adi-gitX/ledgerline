import type { EvidenceCheck } from "../../src/core/types";
import { copyIconButton } from "./copy";
import { $, type Child, h } from "./dom";
import { icon, type IconName } from "./icons";
import { AGENT_ORDER, type RunView, type TraceEntry } from "./model";

/**
 * The trace: every event the run emitted, in order, with real filters. Rows are appended once
 * (the model only appends) and filtering toggles their visibility, so nothing is re-fetched or
 * re-derived. The list is its own scroll box; Follow keeps it at the newest row and pauses
 * itself the moment the reader scrolls up, resuming when they scroll back to the bottom.
 */

type TypeFilter = "all" | "agent" | "tool" | "verify" | "policy" | "problems";
const TYPES: [TypeFilter, string][] = [
  ["all", "All"],
  ["agent", "Agents"],
  ["tool", "Tools"],
  ["verify", "Verification"],
  ["policy", "Policy"],
  ["problems", "Problems"],
];

const filter = { agent: null as string | null, type: "all" as TypeFilter, q: "" };
let rendered = 0;
let follow = true;
let unseen = 0;
let citeHandler: (id: string, quote: string) => void = () => {};
let agentHandler: (agent: string | null) => void = () => {};
let knownReceipts: Record<string, unknown> = {};

export function onCite(fn: (id: string, quote: string) => void): void {
  citeHandler = fn;
}

/** Called when the agent filter changes from the trace's own control, so the pipeline can follow. */
export function onTraceAgent(fn: (agent: string | null) => void): void {
  agentHandler = fn;
}

/** A receipt id as a link to the receipt. Dashed red when the id is not in the ledger. */
export function citeButton(id: string, quote: string, exists = true): HTMLElement {
  const b = h("button", { class: `rid${exists ? "" : " missing"}`, type: "button", translate: "no", title: exists ? "Open this receipt and highlight the quote" : "No receipt with this id exists in the ledger" }, id);
  b.addEventListener("click", () => citeHandler(id, quote));
  return b;
}

const fmtT = (t: number | undefined): string => (t === undefined ? "" : `+${(t / 1000).toFixed(t < 10_000 ? 2 : 1)}s`);
const agentName = (a: string): string => (a === "sys" ? "system" : a);

function iconFor(e: TraceEntry): IconName {
  switch (e.kind) {
    case "agent":
      return "chevron";
    case "out":
      return "check";
    case "tool":
      return "tool";
    case "result":
      return "receipt";
    case "good":
      return e.cat === "policy" ? "policy" : "pass";
    case "warn":
      return e.cat === "policy" ? "gate" : e.cat === "verify" ? "warn" : "retry";
    case "bad":
      return e.cat === "guard" ? "lock" : e.cat === "policy" ? "blocked" : "fail";
    default:
      return "play";
  }
}

function checkList(checks: EvidenceCheck[]): HTMLElement {
  return h(
    "ul",
    { class: "checks" },
    ...checks.map((c) =>
      h(
        "li",
        { class: c.ok ? "ok" : "bad" },
        icon(c.ok ? "pass" : "fail", 13),
        citeButton(c.receiptId, c.quote, c.receiptId in knownReceipts),
        h("q", {}, c.quote.length > 160 ? `${c.quote.slice(0, 160)}…` : c.quote),
        c.reason ? h("em", {}, c.reason) : null,
      ),
    ),
  );
}

/** Splits the title around the receipt id so the id becomes a link. */
function titleNode(e: TraceEntry): HTMLElement {
  const t = h("span", { class: "ev-title" });
  const id = e.receiptId;
  const at = id ? e.title.indexOf(id) : -1;
  if (id && at >= 0) t.append(e.title.slice(0, at), citeButton(id, ""), e.title.slice(at + id.length));
  else t.append(e.title);
  return t;
}

function searchText(e: TraceEntry): string {
  return [e.title, e.agent, e.receiptId, e.why, e.detail?.content, ...(e.notes ?? []), ...(e.danger ?? []), ...(e.checks ?? []).flatMap((c) => [c.receiptId, c.quote, c.reason])]
    .filter(Boolean)
    .join("\n")
    .toLowerCase();
}

function entryNode(e: TraceEntry): HTMLElement {
  const body: Child[] = [];
  if (e.why) body.push(h("p", { class: "why" }, e.why));
  if (e.detail) {
    const content = e.detail.content;
    body.push(h("details", {}, h("summary", {}, icon("chevron", 12), e.detail.summary), h("div", { class: "payload" }, h("pre", {}, content), copyIconButton(() => content, "Copy this payload"))));
  }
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
  const li = h(
    "li",
    { class: `ev ${e.kind}`, "data-agent": e.agent, "data-cat": e.cat, "data-kind": e.kind },
    h("span", { class: "ev-t" }, fmtT(e.t)),
    h("span", { class: "ev-agent" }, agentName(e.agent)),
    h("span", { class: "ev-ic", "aria-hidden": "true" }, icon(iconFor(e), 13)),
    titleNode(e),
    h("span", { class: "ev-ops" }),
    body.length ? h("div", { class: "ev-body" }, ...body) : null,
  );
  textOf.set(li, searchText(e));
  return li;
}

const textOf = new WeakMap<HTMLElement, string>();

function matches(li: HTMLElement): boolean {
  const { agent, cat, kind } = li.dataset;
  if (filter.agent && agent !== filter.agent) return false;
  switch (filter.type) {
    case "agent":
      if (cat !== "agent" && cat !== "run") return false;
      break;
    case "tool":
      if (cat !== "tool") return false;
      break;
    case "verify":
      if (cat !== "verify") return false;
      break;
    case "policy":
      if (cat !== "policy" && cat !== "guard") return false;
      break;
    case "problems":
      if (kind !== "warn" && kind !== "bad") return false;
      break;
  }
  return !filter.q || (textOf.get(li) ?? "").includes(filter.q);
}

const active = (): boolean => !!filter.agent || filter.type !== "all" || !!filter.q;
const rows = (): HTMLElement[] => [...$("#trace").querySelectorAll<HTMLElement>(":scope > .ev")];

/** Applies the filters to every row, marks repeated agent names, and updates the count line. */
function applyFilters(): void {
  let shown = 0;
  let prev: string | null = null;
  const all = rows();
  for (const li of all) {
    const ok = matches(li);
    li.hidden = !ok;
    if (!ok) continue;
    shown++;
    li.querySelector(".ev-agent")?.classList.toggle("same", li.dataset.agent === prev && li.dataset.kind !== "agent");
    prev = li.dataset.agent ?? null;
  }
  const list = $("#trace");
  let none = list.querySelector<HTMLElement>(":scope > .no-match");
  if (all.length && !shown) {
    if (!none) {
      none = h("li", { class: "empty no-match" }, "No events match these filters. ");
      const clear = h("button", { class: "btn-line small", type: "button" }, "Clear filters");
      clear.addEventListener("click", clearFilters);
      none.append(clear);
      list.append(none);
    }
  } else none?.remove();
  syncControls(shown, all.length);
  if (follow) scrollToEnd();
}

function syncControls(shown: number, total: number): void {
  const line = document.getElementById("trace-filter-line");
  if (!line) return;
  for (const b of line.querySelectorAll<HTMLButtonElement>("[data-type]")) b.setAttribute("aria-pressed", String(b.dataset.type === filter.type));
  const sel = document.getElementById("trace-agent") as HTMLSelectElement | null;
  if (sel) sel.value = filter.agent ?? "";
  const count = line.querySelector(".tf-count") as HTMLElement;
  const clear = line.querySelector(".tf-clear") as HTMLElement;
  count.textContent = total ? (active() ? `Showing ${shown} of ${total} events` : `${total} events`) : "";
  clear.hidden = !active();
  const fb = document.getElementById("trace-follow");
  if (fb) {
    fb.setAttribute("aria-pressed", String(follow));
    const lbl = fb.querySelector(".lbl");
    if (lbl) lbl.textContent = follow ? "Following" : unseen ? `Follow, ${unseen} new` : "Follow";
  }
}

function scrollToEnd(): void {
  const list = $("#trace");
  list.scrollTop = list.scrollHeight;
}

function setFollow(on: boolean): void {
  follow = on;
  if (on) {
    unseen = 0;
    scrollToEnd();
  }
  syncControls(rows().filter((r) => !r.hidden).length, rows().length);
}

export function clearFilters(): void {
  const hadAgent = !!filter.agent;
  filter.agent = null;
  filter.type = "all";
  filter.q = "";
  const q = document.getElementById("trace-q") as HTMLInputElement | null;
  if (q) q.value = "";
  applyFilters();
  if (hadAgent) agentHandler(null);
}

/** Set by the pipeline when a stage is selected. Does not call back. */
export function setAgentFilter(agent: string | null): void {
  filter.agent = agent;
  applyFilters();
}

/** Builds the trace controls once: agent, type, search, expand and collapse, follow. */
export function initTraceTools(): void {
  const agent = h("select", { id: "trace-agent", class: "select", "aria-label": "Filter the trace by agent" }, h("option", { value: "" }, "All agents"), ...AGENT_ORDER.map((a) => h("option", { value: a }, a)), h("option", { value: "sys" }, "system")) as HTMLSelectElement;
  agent.addEventListener("change", () => {
    filter.agent = agent.value || null;
    applyFilters();
    agentHandler(filter.agent);
  });
  const q = h("input", { id: "trace-q", type: "search", placeholder: "Search events", "aria-label": "Search the trace", autocomplete: "off", spellcheck: "false" }) as HTMLInputElement;
  q.addEventListener("input", () => {
    filter.q = q.value.trim().toLowerCase();
    applyFilters();
  });
  const setOpen = (open: boolean) => {
    for (const d of $("#trace").querySelectorAll<HTMLDetailsElement>(":scope > .ev:not([hidden]) details")) d.open = open;
  };
  const expand = h("button", { class: "icon-btn", type: "button", "aria-label": "Expand every payload", title: "Expand every payload" }, icon("expand"));
  expand.addEventListener("click", () => setOpen(true));
  const collapse = h("button", { class: "icon-btn", type: "button", "aria-label": "Collapse every payload", title: "Collapse every payload" }, icon("collapse"));
  collapse.addEventListener("click", () => setOpen(false));
  const fb = h("button", { id: "trace-follow", class: "follow", type: "button", "aria-pressed": "true", title: "Keep the newest event in view" }, icon("follow", 13), h("span", { class: "lbl" }, "Following"));
  fb.addEventListener("click", () => setFollow(!follow));
  $("#trace-tools").replaceChildren(h("label", { class: "search" }, icon("search", 13), q), agent, expand, collapse, fb);

  const types = h("div", { class: "seg small", role: "group", "aria-label": "Filter the trace by event type" });
  for (const [key, label] of TYPES) {
    const b = h("button", { class: "seg-btn", type: "button", "data-type": key, "aria-pressed": String(key === "all") }, label);
    b.addEventListener("click", () => {
      filter.type = key;
      applyFilters();
    });
    types.append(b);
  }
  const clear = h("button", { class: "btn-line small tf-clear", type: "button", hidden: true }, icon("close", 12), "Clear filters");
  clear.addEventListener("click", clearFilters);
  const line = h("div", { id: "trace-filter-line", class: "trace-filters" }, types, h("span", { class: "tf-count", "aria-live": "polite" }), clear);
  $("#trace").before(line);

  const list = $("#trace");
  list.addEventListener("scroll", () => {
    const atEnd = list.scrollHeight - list.scrollTop - list.clientHeight < 24;
    if (atEnd && !follow) setFollow(true);
    else if (!atEnd && follow) {
      follow = false;
      syncControls(rows().filter((r) => !r.hidden).length, rows().length);
    }
  });
  syncControls(0, 0);
}

export function setTraceToolsVisible(on: boolean): void {
  $("#trace-tools").hidden = !on;
  const line = document.getElementById("trace-filter-line");
  if (line) line.hidden = !on;
}

/** Appends entries the list has not shown yet. */
export function renderTrace(v: RunView): void {
  knownReceipts = v.receipts;
  const list = $("#trace");
  if (v.entries.length < rendered) resetTrace();
  if (rendered === 0 && v.entries.length) list.replaceChildren();
  const added = v.entries.length - rendered;
  for (; rendered < v.entries.length; rendered++) list.append(entryNode(v.entries[rendered] as TraceEntry));
  if (!added) return;
  applyFilters();
  if (follow) scrollToEnd();
  else {
    unseen += added;
    syncControls(rows().filter((r) => !r.hidden).length, rows().length);
  }
}

export function resetTrace(message?: string): void {
  rendered = 0;
  unseen = 0;
  follow = true;
  $("#trace").replaceChildren(...(message ? [h("li", { class: "empty" }, message)] : []));
  syncControls(0, 0);
}

/** A row for something that happened outside the event stream: a stop, a rejected request, a dropped connection. */
export function traceNotice(kind: "warn" | "bad" | "info", title: string, lines: string[] = []): void {
  const list = $("#trace");
  list.querySelector(":scope > .empty:not(.no-match)")?.remove();
  list.append(entryNode({ agent: "sys", kind, cat: "run", title, ...(lines.length ? { notes: lines } : {}) }));
  applyFilters();
  scrollToEnd();
}

/** Events attributed to one agent, for the stage summary. */
export function eventsFor(v: RunView, agent: string): number {
  return v.entries.filter((e) => e.agent === agent).length;
}

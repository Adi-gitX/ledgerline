import type { AuditEntry, ProposedAction, Report } from "../../src/core/types";
import { api, ApiError, type Integrity, type PublicRun } from "./api";
import { $, button, type Child, download, h, shake } from "./dom";
import { toast } from "./toast";
import { citeButton } from "./trace";

export interface ResultState {
  runId: string;
  report: Report;
  audit: AuditEntry[];
  integrity: Integrity | null;
}

let state: ResultState | null = null;
let onChange: (run: PublicRun) => void = () => {};

export function onRunUpdated(fn: (run: PublicRun) => void): void {
  onChange = fn;
}

const OPERATOR_KEY = "ledgerline.operator";
const short = (hash: string) => hash.slice(0, 12);
const time = (iso: string) => new Date(iso).toISOString().replace("T", " ").slice(0, 19) + " UTC";

export function clearResult(message: string): void {
  state = null;
  $("#result").replaceChildren(h("p", { class: "muted" }, message));
}

/** Skeleton placeholder in the result panel while a run streams or a stored run loads. */
export function loadingResult(message: string): void {
  state = null;
  $("#result").replaceChildren(
    h("div", { class: "skeleton", "aria-hidden": "true" }, h("i", { class: "w80" }), h("i", { class: "w95" }), h("i", { class: "w60" }), h("i", { class: "block" }), h("i", { class: "w70" })),
    h("p", { class: "muted small", role: "status" }, message),
  );
}

export function showResult(next: ResultState): void {
  state = next;
  render();
}

function stateChip(a: ProposedAction): HTMLElement {
  const ap = a.approval;
  switch (ap.state) {
    case "approved":
    case "rejected":
      return h(
        "div",
        { class: "decided" },
        h("span", { class: `chip ${ap.state === "approved" ? "ok" : "bad"}` }, ap.state),
        h("small", {}, `by ${ap.operator}${ap.at ? `, ${time(ap.at)}` : ""}`),
        ap.note ? h("small", {}, ap.note) : null,
        ap.auditHash ? h("small", { class: "mono" }, `audit entry ${short(ap.auditHash)}`) : null,
      );
    case "pending_approval":
      return h("span", { class: "chip d-needs_approval" }, "awaiting approval");
    default:
      return h("span", { class: `chip d-${a.policy.decision}` }, a.policy.decision.replace("_", " "));
  }
}

async function decide(a: ProposedAction, decision: "approved" | "rejected", noteInput: HTMLInputElement, msg: HTMLElement, buttons: HTMLButtonElement[]): Promise<void> {
  if (!state) return;
  const operatorInput = $("#operator") as HTMLInputElement;
  const operator = operatorInput.value.trim();
  if (!operator) {
    msg.textContent = "Enter your name above first; it goes into the audit log.";
    shake(operatorInput);
    operatorInput.focus();
    operatorInput.focus();
    return;
  }
  localStorage.setItem(OPERATOR_KEY, operator);
  buttons.forEach((b) => (b.disabled = true));
  msg.textContent = "Recording...";
  try {
    const res = await api.decide(state.runId, a.id, { decision, operator, note: noteInput.value.trim() });
    state = { runId: state.runId, report: res.run.report as Report, audit: res.run.audit, integrity: res.integrity };
    onChange(res.run);
    render();
  } catch (e) {
    buttons.forEach((b) => (b.disabled = false));
    msg.textContent = e instanceof ApiError ? (e.status === 404 ? `${e.message}. Runs are kept in memory per server instance; start a new run to approve.` : e.message) : "Network error, nothing was recorded.";
  }
}

function actionsTable(r: Report): HTMLElement {
  const tbody = h("tbody");
  for (const a of r.actions) {
    const decision = h("td", {}, stateChip(a), h("small", {}, a.policy.reasons.join("; ")));
    if (a.approval.state === "pending_approval") {
      const note = h("input", { type: "text", class: "note", placeholder: "Note for the audit log (optional)", maxlength: "500", "aria-label": `Note for ${a.action.kind} ${a.action.target}` }) as HTMLInputElement;
      const msg = h("small", { class: "msg", role: "status" });
      const buttons: HTMLButtonElement[] = [];
      buttons.push(button("Approve", "mini ok", () => void decide(a, "approved", note, msg, buttons)), button("Reject", "mini bad", () => void decide(a, "rejected", note, msg, buttons)));
      decision.append(h("div", { class: "approve" }, ...buttons), note, msg);
    }
    tbody.append(h("tr", {}, h("td", {}, h("code", {}, a.action.kind), h("small", { class: "mono" }, a.id)), h("td", {}, h("strong", {}, a.action.target), h("small", {}, a.action.detail)), decision));
  }
  return h("table", { class: "actions", id: "approvals" }, h("thead", {}, h("tr", {}, h("th", {}, "Action"), h("th", {}, "Target / detail"), h("th", {}, "Decision"))), tbody);
}

function auditTrail(s: ResultState): HTMLElement | null {
  const gated = s.report.actions.filter((a) => a.policy.decision === "needs_approval");
  if (!gated.length) return null;
  const valid = s.integrity ? s.integrity.valid : true;
  const head = h(
    "div",
    { class: "audit-head" },
    h("span", { class: `chip ${valid ? "ok" : "bad"}` }, valid ? "audit chain verified" : `audit chain broken at ${s.integrity?.brokenAt}`),
    h("small", { class: "mono" }, `ledger root ${short(s.report.ledgerRoot)}, head ${short(s.report.auditHead)}`),
  );
  const items = s.audit.map((e) =>
    h(
      "li",
      {},
      h("span", { class: `chip ${e.decision === "approved" ? "ok" : "bad"}` }, `#${e.seq} ${e.decision}`),
      h("span", {}, ` ${e.operator} on `),
      h("code", {}, e.actionId),
      h("small", {}, ` ${time(e.at)}${e.note ? `, "${e.note}"` : ""}`),
      h("small", { class: "mono chain" }, `${short(e.prevHash)} -> ${short(e.hash)}`),
    ),
  );
  return h(
    "div",
    { class: "audit" },
    h("div", { class: "label" }, "Approval audit trail (sha-256 chained to the receipt ledger)"),
    head,
    items.length ? h("ol", { class: "audit-list" }, ...items) : h("p", { class: "muted small" }, "No decisions yet. Approvals and rejections are recorded server side and chained here."),
  );
}

function render(): void {
  if (!state) return;
  const r = state.report;
  const parts: Child[] = [];
  if (r.rootCause) {
    const rc = r.rootCause;
    parts.push(
      h(
        "div",
        { class: "rootcause" },
        h("div", { class: "rc-top" }, h("span", { class: "chip ok" }, "verified root cause"), h("span", { class: "chip" }, rc.category.replaceAll("_", " ")), h("span", { class: "chip" }, `evidence score ${rc.score}`)),
        h("p", {}, rc.claim),
        h("div", { class: "label" }, "Citations (click to open the receipt)"),
        h("ul", { class: "cites" }, ...rc.citations.map((c) => h("li", {}, citeButton(c.receiptId, c.quote), h("span", { class: "tool" }, c.tool), h("q", {}, c.quote)))),
      ),
    );
  } else {
    parts.push(
      h(
        "div",
        { class: "rootcause none" },
        h("span", { class: "chip bad" }, "inconclusive"),
        h("p", {}, "No claim survived verification, so nothing was auto-remediated. That is the intended outcome when the evidence is thin: the run escalates to a human with the full receipt ledger instead of guessing."),
      ),
    );
  }
  for (const f of r.otherFindings) parts.push(h("div", { class: "finding" }, h("span", { class: "chip ok" }, `also verified: ${f.id}`), h("p", {}, f.claim)));
  if (r.rejected.length) {
    parts.push(
      h(
        "details",
        { class: "rejected" },
        h("summary", {}, `${r.rejected.length} rejected or unsupported claim(s)`),
        ...r.rejected.map((x) => h("div", { class: "rej" }, h("span", { class: "chip " + (x.status === "rejected" ? "bad" : "warn") }, `${x.status}, round ${x.round}`), h("p", {}, x.claim), h("ul", {}, ...x.reasons.map((y) => h("li", {}, y))))),
      ),
    );
  }
  const operator = h("input", { type: "text", id: "operator", maxlength: "80", placeholder: "Your name", value: localStorage.getItem(OPERATOR_KEY) ?? "", autocomplete: "name", "aria-label": "Operator name for approvals" });
  const needsOperator = r.actions.some((a) => a.approval.state === "pending_approval");
  parts.push(h("div", { class: "label" }, "Proposed actions after policy"));
  if (needsOperator) parts.push(h("label", { class: "operator" }, h("span", {}, "Approving as"), operator));
  parts.push(actionsTable(r));
  const trail = auditTrail(state);
  if (trail) parts.push(trail);
  const st = r.stats;
  parts.push(
    h(
      "div",
      { class: "stats" },
      ...[
        ["tool calls", st.toolCalls],
        ["model calls", st.modelCalls],
        ["analyst rounds", st.rounds],
        ["retries", st.toolRetries + st.modelRetries],
        ["schema repairs", st.modelRepairs],
        ["wall time ms", st.durationMs],
      ].map(([k, v]) => h("div", {}, h("b", {}, String(v)), h("span", {}, String(k)))),
    ),
  );
  const current = state;
  parts.push(
    h(
      "div",
      { class: "downloads" },
      button("Download postmortem (.md)", "mini", () => download(`${current.runId}.md`, "text/markdown", current.report.markdown)),
      button("Download report (.json)", "mini", () => download(`${current.runId}.json`, "application/json", JSON.stringify({ ...current.report, audit: current.audit }, null, 2))),
      copyLinkButton(current.runId),
    ),
  );
  $("#result").replaceChildren(...parts.filter((p): p is Node | string => !!p));
}

/** The label is the feedback: it reads Copied for a moment. Only a refused clipboard raises a notice. */
function copyLinkButton(runId: string): HTMLButtonElement {
  const url = `${location.origin}/?run=${runId}`;
  const b = button("Copy run link", "mini copy", () => {
    const copied = () => {
      b.textContent = "Copied";
      b.dataset.state = "copied";
      window.setTimeout(() => {
        b.textContent = "Copy run link";
        delete b.dataset.state;
      }, 2500);
    };
    const refused = () => toast({ tone: "error", message: `The browser did not allow copying. The run link is ${url}` });
    if (!navigator.clipboard) return refused();
    navigator.clipboard.writeText(url).then(copied, refused);
  });
  b.setAttribute("aria-live", "polite");
  return b;
}

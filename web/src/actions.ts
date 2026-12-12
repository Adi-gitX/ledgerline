import type { ProposedAction, Report } from "../../src/core/types";
import { api, ApiError, type PublicRun } from "./api";
import { copyIconButton } from "./copy";
import { $, type Child, h, shake } from "./dom";
import { icon, type IconName } from "./icons";
import type { ResultState } from "./result";

/**
 * The Actions tab. Every proposed fix with the guardian's decision and reasons. Gated actions
 * take a named operator and a confirming second press; the decision is recorded server side in
 * a sha-256 chain anchored to the receipt ledger. Ledgerline never executes an action, and a
 * blocked action has no approve control at all (the server would refuse it with 409 anyway).
 */

const OPERATOR_KEY = "ledgerline.operator";
const CONFIRM_MS = 6000;
const short = (hash: string) => `${hash.slice(0, 12)}…`;
const time = (iso: string) => new Date(iso).toISOString().replace("T", " ").slice(0, 19) + " UTC";

type Update = (next: ResultState, run: PublicRun) => void;

export function resetActions(): void {
  $("#actions").replaceChildren(
    h("p", { class: "lead" }, "Proposed fixes appear here after the guardian has checked them against policy. Ledgerline never executes an action: low-risk ones are marked allowed, risky ones wait for a named person, dangerous ones are blocked."),
  );
}

const STATE: Record<string, { label: string; cls: string; icon: IconName }> = {
  auto: { label: "Allowed by policy", cls: "auto", icon: "policy" },
  pending_approval: { label: "Awaiting approval", cls: "pending", icon: "gate" },
  approved: { label: "Approved", cls: "approved", icon: "approved" },
  rejected: { label: "Rejected", cls: "rejected", icon: "close" },
  blocked: { label: "Blocked", cls: "blocked", icon: "blocked" },
};

async function decide(s: ResultState, a: ProposedAction, decision: "approved" | "rejected", note: HTMLInputElement, msg: HTMLElement, buttons: HTMLButtonElement[], update: Update): Promise<void> {
  const operatorInput = $("#operator") as HTMLInputElement;
  const operator = operatorInput.value.trim();
  if (!operator) {
    msg.textContent = "Enter your name first. It is written into the audit chain.";
    shake(operatorInput);
    operatorInput.focus();
    return;
  }
  localStorage.setItem(OPERATOR_KEY, operator);
  buttons.forEach((b) => (b.disabled = true));
  msg.textContent = "Recording…";
  try {
    const res = await api.decide(s.runId, a.id, { decision, operator, note: note.value.trim() });
    update({ runId: s.runId, report: res.run.report as Report, audit: res.run.audit, integrity: res.integrity }, res.run);
    // Keep the reader on the action they just decided.
    requestAnimationFrame(() => document.getElementById(`act-${a.id}`)?.querySelector<HTMLElement>(".decided")?.focus());
  } catch (e) {
    buttons.forEach((b) => (b.disabled = false));
    msg.textContent =
      e instanceof ApiError ? (e.status === 404 ? `${e.message}. Runs are kept in memory per server instance; start a new run to approve.` : e.message) : "Network error. Nothing was recorded.";
  }
}

function approveBox(s: ResultState, a: ProposedAction, update: Update): HTMLElement {
  const note = h("input", { type: "text", class: "input", placeholder: "Note for the audit chain (optional)", maxlength: "500", "aria-label": `Note for ${a.action.kind} ${a.action.target}` }) as HTMLInputElement;
  const msg = h("p", { class: "msg", role: "status" });
  const approve = h("button", { class: "btn approve", type: "button" }, icon("check", 13), "Approve") as HTMLButtonElement;
  const reject = h("button", { class: "btn-line", type: "button" }, icon("close", 13), "Reject") as HTMLButtonElement;
  const buttons = [approve, reject];
  let armed = 0;
  const disarm = () => {
    window.clearTimeout(armed);
    armed = 0;
    approve.replaceChildren(icon("check", 13), "Approve");
    approve.classList.remove("primary");
    approve.classList.add("approve");
  };
  approve.addEventListener("click", () => {
    if (!armed) {
      if (!($("#operator") as HTMLInputElement).value.trim()) return void decide(s, a, "approved", note, msg, buttons, update);
      approve.replaceChildren(icon("check", 13), "Confirm approval");
      approve.classList.remove("approve");
      approve.classList.add("primary");
      msg.textContent = "Press again to record the approval.";
      armed = window.setTimeout(() => {
        disarm();
        msg.textContent = "";
      }, CONFIRM_MS);
      return;
    }
    disarm();
    void decide(s, a, "approved", note, msg, buttons, update);
  });
  approve.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && armed) {
      disarm();
      msg.textContent = "";
    }
  });
  reject.addEventListener("click", () => {
    disarm();
    void decide(s, a, "rejected", note, msg, buttons, update);
  });
  return h(
    "div",
    { class: "approve-box" },
    h("p", { class: "consequence" }, `Your decision is chained to ledger root ${short(s.report.ledgerRoot)}. Approving records consent; nothing is executed.`),
    note,
    h("div", { class: "row" }, approve, reject),
    msg,
  );
}

function actionItem(s: ResultState, a: ProposedAction, update: Update): HTMLElement {
  const st = STATE[a.approval.state] ?? STATE.auto!;
  const ap = a.approval;
  const parts: Child[] = [
    h("div", { class: "action-head" }, h("span", { class: `decision ${st.cls}` }, icon(st.icon, 13), st.label), h("span", { class: "risk" }, `${a.policy.risk} risk`)),
    h("strong", { class: "action-target" }, a.action.target),
    h("div", { class: "action-head" }, h("code", { class: "action-kind" }, a.action.kind), h("code", { class: "action-kind", translate: "no" }, a.id)),
    h("p", { class: `action-detail${a.policy.decision === "blocked" ? " danger" : ""}` }, a.action.detail),
    h("p", { class: "policy-why" }, `Policy: ${a.policy.reasons.join("; ")}`),
  ];
  if (ap.state === "pending_approval") parts.push(approveBox(s, a, update));
  if (ap.state === "approved" || ap.state === "rejected")
    parts.push(
      h(
        "p",
        { class: "decided", tabindex: "-1" },
        `${ap.state === "approved" ? "Approved" : "Rejected"} by ${ap.operator}${ap.at ? `, ${time(ap.at)}` : ""}${ap.note ? `. "${ap.note}"` : ""}`,
        ap.auditHash ? h("span", {}, " Audit entry ", h("code", { translate: "no" }, short(ap.auditHash))) : null,
      ),
    );
  if (ap.state === "blocked") parts.push(h("p", { class: "policy-why" }, "Blocked actions cannot be approved by anyone. The server refuses the request."));
  return h("li", { class: "action", id: `act-${a.id}` }, ...parts);
}

function auditChain(s: ResultState): HTMLElement | null {
  const gated = s.report.actions.some((a) => a.policy.decision === "needs_approval");
  if (!gated) return null;
  const valid = s.integrity?.valid ?? null;
  const stateLabel =
    valid === null
      ? h("span", { class: "audit-state" }, icon("wait", 13), "Checking the chain…")
      : h("span", { class: `audit-state ${valid ? "ok" : "bad"}` }, icon(valid ? "policy" : "fail", 13), valid ? "Chain verified" : `Broken at entry ${s.integrity?.brokenAt}`);
  const items: HTMLElement[] = [
    h("li", { class: "root" }, h("strong", {}, "Receipt ledger root"), h("span", { class: "hash mono", translate: "no" }, short(s.report.ledgerRoot))),
    ...s.audit.map((e) =>
      h(
        "li",
        {},
        h("span", {}, h("strong", {}, `#${e.seq} `), h("span", { class: e.decision }, e.decision), ` by ${e.operator} on `, h("code", { translate: "no" }, e.actionId)),
        h("span", { class: "muted" }, `${time(e.at)}${e.note ? `. "${e.note}"` : ""}`),
        h("span", { class: "hash mono", translate: "no" }, `${short(e.prevHash)} → ${short(e.hash)}`),
      ),
    ),
  ];
  return h(
    "section",
    { class: "block" },
    h("div", { class: "block-head" }, h("h3", {}, "Audit chain"), stateLabel),
    h(
      "dl",
      { class: "facts" },
      h("dt", {}, "Ledger root"),
      h("dd", { class: "row" }, h("code", { translate: "no" }, short(s.report.ledgerRoot)), copyIconButton(() => s.report.ledgerRoot, "Copy the full ledger root")),
      h("dt", {}, "Chain head"),
      h("dd", { class: "row" }, h("code", { translate: "no" }, short(s.report.auditHead)), copyIconButton(() => s.report.auditHead, "Copy the full chain head")),
    ),
    h("ol", { class: "chain" }, ...items),
    s.audit.length ? null : h("p", { class: "hint" }, "No decisions yet. Each approval or rejection is hashed with the previous entry and appended here."),
  );
}

export function renderActions(s: ResultState, update: Update): void {
  const r = s.report;
  const parts: Child[] = [];
  if (!r.actions.length) {
    $("#actions").replaceChildren(h("p", { class: "lead" }, r.rootCause ? "The remediator proposed no actions for this run." : "No actions were proposed because no root cause was verified."));
    return;
  }
  const pending = r.actions.some((a) => a.approval.state === "pending_approval");
  const intro = h("p", { class: "lead" }, "Ledgerline never executes these. The guardian sorted each proposal against policy; gated ones need a named person and a second press to confirm.");
  parts.push(h("section", { class: "block" }, intro));
  if (pending) {
    const operator = h("input", { type: "text", id: "operator", class: "input", maxlength: "80", placeholder: "Your name", value: localStorage.getItem(OPERATOR_KEY) ?? "", autocomplete: "name" });
    parts.push(h("label", { class: "operator", for: "operator" }, h("span", {}, "Deciding as"), operator));
  }
  parts.push(h("section", { class: "block" }, h("ol", { class: "action-list", id: "approvals" }, ...r.actions.map((a) => actionItem(s, a, update)))));
  const chain = auditChain(s);
  if (chain) parts.push(chain);
  $("#actions").replaceChildren(...parts.filter((p): p is Node => !!p));
}

import type { AuditEntry, Finding, Report } from "../../src/core/types";
import type { Integrity, PublicRun } from "./api";
import { renderActions, resetActions } from "./actions";
import { copyTextButton } from "./copy";
import { $, button, type Child, download, h } from "./dom";
import { icon } from "./icons";
import { setInspectorTab } from "./inspector";
import type { VerdictView } from "./model";
import { citeButton } from "./trace";

/**
 * The Conclusion tab, in the order an investigator reads it: what was concluded, how it was
 * verified, what the evidence is, which claims were thrown out, and what is proposed next. Only
 * a claim that passed the verifier is set as a statement; everything else is labelled for what it is.
 */

export interface ResultState {
  runId: string;
  report: Report;
  audit: AuditEntry[];
  integrity: Integrity | null;
  verdicts?: Record<string, VerdictView>;
  receipts?: Record<string, unknown>;
}

let state: ResultState | null = null;
let onChange: (run: PublicRun) => void = () => {};

export function onRunUpdated(fn: (run: PublicRun) => void): void {
  onChange = fn;
}

export const SCORE_RULE = "0.25 per tool that corroborates the claim plus 0.1 per checked quote, capped at 1. It counts evidence; it is not a probability.";

export function idleResult(): void {
  state = null;
  $("#result").replaceChildren(
    h(
      "div",
      { class: "idle-block" },
      h("p", { class: "idle-statement" }, "Every conclusion has a receipt."),
      h("p", { class: "lead" }, "Seven agents investigate the incident. A claim reaches this panel only if it quotes a hashed tool receipt and passes a deterministic verifier. A fix reaches an operator only after a policy gate."),
      h(
        "ol",
        { class: "idle-steps" },
        h("li", {}, "Pick a bundled incident, or paste your own."),
        h("li", {}, "Switch on a failure if you want to watch the pipeline recover or refuse."),
        h("li", {}, "Run the investigation. The verified conclusion lands here, receipts under Evidence, gated fixes under Actions."),
      ),
    ),
  );
  resetActions();
}

export function clearResult(message: string): void {
  state = null;
  $("#result").replaceChildren(h("p", { class: "lead" }, message));
  resetActions();
}

export function failedResult(title: string, detail: string): void {
  state = null;
  $("#result").replaceChildren(h("div", { class: "error-block", role: "alert" }, h("strong", {}, title), h("p", {}, detail)));
  resetActions();
}

/** Placeholder while a run streams or a stored run loads. */
export function loadingResult(message: string): void {
  state = null;
  $("#result").replaceChildren(
    h("div", { class: "skeleton", "aria-hidden": "true" }, h("i", { class: "w60" }), h("i", { class: "w95" }), h("i", { class: "w80" }), h("i", { class: "tall" }), h("i", { class: "w70" })),
    h("p", { class: "lead", role: "status" }, message),
  );
  resetActions();
}

export function showResult(next: ResultState): void {
  state = next;
  render();
}

/** Keeps verdict checks current when the result was shown before the view finished replaying. */
export function updateResultContext(verdicts: Record<string, VerdictView>, receipts: Record<string, unknown>): void {
  if (!state) return;
  state.verdicts = verdicts;
  state.receipts = receipts;
}

function block(title: string, hint: string | null, ...children: Child[]): HTMLElement {
  return h("section", { class: "block" }, h("div", { class: "block-head" }, h("h3", {}, title), hint ? h("span", { class: "hint" }, hint) : null), ...children);
}

/**
 * The evidence weight and how it was reached. The score comes from the verifier; the sum is shown
 * only when the passing checks reproduce it, so the page never invents arithmetic.
 */
function weightBlock(f: Finding, verdict: VerdictView | undefined): HTMLElement {
  const passing = verdict ? f.citations.filter((c) => verdict.checks.some((k) => k.ok && k.receiptId === c.receiptId && k.quote === c.quote)) : f.citations;
  const tools = new Set(passing.map((c) => c.tool)).size;
  const quotes = passing.length;
  const raw = 0.25 * tools + 0.1 * quotes;
  const matches = Math.round(Math.min(1, raw) * 100) / 100 === f.score;
  return block(
    "Evidence weight",
    null,
    h("p", { class: "weight" }, h("b", {}, f.score.toFixed(2)), h("span", { class: "muted" }, "of 1.00")),
    matches
      ? h("p", { class: "weight-sum" }, h("code", {}, `0.25 × ${tools} tool${tools === 1 ? "" : "s"} + 0.1 × ${quotes} quote${quotes === 1 ? "" : "s"} = ${raw.toFixed(2)}`), raw > 1 ? ", capped at 1.00" : "")
      : null,
    h("p", { class: "hint" }, SCORE_RULE),
  );
}

function citations(f: Finding, verdict: VerdictView | undefined, receipts: Record<string, unknown>): HTMLElement {
  return h(
    "ul",
    { class: "cites" },
    ...f.citations.map((c) => {
      const check = verdict?.checks.find((k) => k.receiptId === c.receiptId && k.quote === c.quote);
      const ok = check ? check.ok : true;
      return h(
        "li",
        { class: ok ? "ok" : "bad" },
        icon(ok ? "pass" : "fail", 13),
        h("span", { class: "cite-meta" }, citeButton(c.receiptId, c.quote, c.receiptId in receipts || !Object.keys(receipts).length), h("span", {}, c.tool), h("span", {}, ok ? "quote found in receipt" : "quote not found")),
        h("q", {}, c.quote),
        check?.reason ? h("em", {}, check.reason) : null,
      );
    }),
  );
}

function render(): void {
  if (!state) return;
  const s = state;
  const r = s.report;
  const receipts = s.receipts ?? {};
  const parts: Child[] = [];

  if (r.rootCause) {
    const rc = r.rootCause;
    const tools = new Set(rc.citations.map((c) => c.tool)).size;
    parts.push(
      h(
        "section",
        { class: "block" },
        h("p", { class: "verdict ok" }, icon("pass", 14), "Root cause verified"),
        h("p", { class: "claim" }, rc.claim),
        h(
          "dl",
          { class: "facts" },
          h("dt", {}, "Category"),
          h("dd", {}, rc.category.replaceAll("_", " ")),
          h("dt", {}, "Evidence"),
          h("dd", {}, `${rc.citations.length} quoted receipt${rc.citations.length === 1 ? "" : "s"} from ${tools} tool${tools === 1 ? "" : "s"}`),
          h("dt", {}, "Evidence weight"),
          h("dd", {}, `${rc.score.toFixed(2)} of 1.00, see below`),
          rc.suspectDeployId ? h("dt", {}, "Suspect deploy") : null,
          rc.suspectDeployId ? h("dd", {}, h("code", { translate: "no" }, rc.suspectDeployId)) : null,
        ),
      ),
    );
    parts.push(block("Verification", "Select a receipt id to open it", citations(rc, s.verdicts?.[rc.id], receipts)));
    parts.push(weightBlock(rc, s.verdicts?.[rc.id]));
  } else {
    parts.push(
      h(
        "section",
        { class: "block" },
        h("p", { class: "verdict none" }, icon("warn", 14), "Inconclusive"),
        h("p", { class: "lead" }, "No claim survived verification, so nothing is stated as the cause and nothing was auto-remediated. That is the intended outcome when the evidence is thin: the run escalates to a person with the full receipt ledger instead of guessing."),
      ),
    );
  }

  if (r.otherFindings.length) {
    parts.push(
      block(
        "Also verified",
        null,
        h(
          "ul",
          { class: "claims" },
          ...r.otherFindings.map((f) =>
            h(
              "li",
              {},
              h("div", { class: "claim-head" }, h("span", { class: "status ok" }, icon("pass", 12), "verified"), h("code", {}, f.id), h("span", { class: "muted" }, `score ${f.score.toFixed(2)}`)),
              h("p", { class: "text" }, f.claim),
              citations(f, s.verdicts?.[f.id], receipts),
            ),
          ),
        ),
      ),
    );
  }

  if (r.rejected.length) {
    parts.push(
      block(
        `Not verified (${r.rejected.length})`,
        "None of these reached the report",
        h(
          "ul",
          { class: "claims" },
          ...r.rejected.map((x) =>
            h(
              "li",
              {},
              h("div", { class: "claim-head" }, h("span", { class: `status ${x.status === "rejected" ? "bad" : "warn"}` }, icon(x.status === "rejected" ? "fail" : "warn", 12), x.status), h("code", {}, x.id), h("span", { class: "muted" }, `round ${x.round}`)),
              h("p", { class: `text claimed${x.status === "rejected" ? " struck" : ""}` }, h("span", { class: "claimed-l" }, "Claimed: "), h("span", { class: "claimed-t" }, x.claim)),
              x.reasons.length ? h("ul", { class: `reasons${x.status === "rejected" ? "" : " warn"}` }, ...x.reasons.map((y) => h("li", {}, y))) : null,
            ),
          ),
        ),
      ),
    );
  }

  const count = (st: string) => r.actions.filter((a) => a.approval.state === st).length;
  const summary = [
    count("auto") && `${count("auto")} allowed by policy`,
    count("pending_approval") && `${count("pending_approval")} awaiting approval`,
    count("approved") && `${count("approved")} approved`,
    count("rejected") && `${count("rejected")} rejected`,
    count("blocked") && `${count("blocked")} blocked`,
  ].filter(Boolean);
  const review = button("", "btn-line", () => setInspectorTab("actions", { focus: true }));
  review.replaceChildren(icon("policy"), r.actions.length ? `Review ${r.actions.length} action${r.actions.length === 1 ? "" : "s"}` : "Open actions");
  parts.push(block("Remediation", null, h("p", { class: "lead" }, r.actions.length ? `${summary.join(", ")}. Ledgerline never executes an action.` : "No actions were proposed."), r.actions.length ? h("div", { class: "row gap-top" }, review) : null));

  const st = r.stats;
  const dl = (label: string, fn: () => void) => {
    const b = button("", "btn-line small", fn);
    b.replaceChildren(icon("download", 13), label);
    return b;
  };
  parts.push(
    block(
      "Run record",
      null,
      h(
        "div",
        { class: "stats" },
        ...(
          [
            ["tool calls", st.toolCalls],
            ["model calls", st.modelCalls],
            ["analyst rounds", st.rounds],
            ["retries", st.toolRetries + st.modelRetries],
            ["schema repairs", st.modelRepairs],
            ["wall time, ms", st.durationMs],
          ] as const
        ).map(([k, v]) => h("div", {}, h("b", {}, String(v)), h("span", {}, k))),
      ),
      h(
        "div",
        { class: "downloads gap-top" },
        dl("Postmortem .md", () => download(`${s.runId}.md`, "text/markdown", s.report.markdown)),
        dl("Report .json", () => download(`${s.runId}.json`, "application/json", JSON.stringify({ ...s.report, audit: s.audit }, null, 2))),
        copyTextButton("Copy run link", () => `${location.origin}/?run=${s.runId}`),
      ),
    ),
  );
  $("#result").replaceChildren(...parts.filter((p): p is Node => !!p));
  renderActions(s, (next, run) => {
    // A decision answered after the reader opened another run belongs to that earlier run: drop it here.
    if (state?.runId !== next.runId) return;
    state = { ...next, verdicts: s.verdicts, receipts: s.receipts };
    onChange(run);
    render();
  });
}

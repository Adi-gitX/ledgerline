import type { Scenario } from "./scenarios";
import type { AuditEntry, Finding, Mode, ProposedAction, Receipt, RejectedClaim, Report, RunStats, VerificationResult } from "./types";

export function toFinding(v: VerificationResult): Finding {
  const f: Finding = {
    id: v.hypothesis.id,
    category: v.hypothesis.category,
    claim: v.hypothesis.claim,
    score: v.score,
    citations: v.checks.filter((c) => c.ok && c.tool).map((c) => ({ receiptId: c.receiptId, tool: c.tool!, quote: c.quote })),
  };
  if (v.hypothesis.suspectDeployId) f.suspectDeployId = v.hypothesis.suspectDeployId;
  return f;
}

export interface ReportInput {
  runId: string;
  scenario: Pick<Scenario, "id" | "title">;
  mode: Mode;
  model: string;
  service: string;
  findings: Finding[];
  rejected: RejectedClaim[];
  actions: ProposedAction[];
  stats: RunStats;
  receipts: Receipt[];
  ledgerRoot: string;
}

const code = (s: string): string => "`" + s + "`";
const cell = (s: string): string => s.replace(/\|/g, "\\|").replace(/\n/g, " ");

/** The reporter is deterministic: the final document only contains verified claims and policy output. */
export function buildReport(i: ReportInput): Report {
  const [rootCause, ...others] = i.findings;
  const report: Report = {
    runId: i.runId,
    scenarioId: i.scenario.id,
    title: i.scenario.title,
    mode: i.mode,
    model: i.model,
    service: i.service,
    status: rootCause ? "root_cause_identified" : "inconclusive",
    rootCause: rootCause ?? null,
    otherFindings: others,
    rejected: i.rejected,
    actions: i.actions,
    stats: i.stats,
    receipts: i.receipts.map((r) => ({ id: r.id, tool: r.tool, args: r.args })),
    ledgerRoot: i.ledgerRoot,
    auditHead: i.ledgerRoot,
    markdown: "",
  };
  report.markdown = renderPostmortem(report, []);
  return report;
}

const decisionLabel = (a: ProposedAction): string => {
  switch (a.approval.state) {
    case "pending_approval":
      return "awaiting approval";
    case "approved":
    case "rejected":
      return `${a.approval.state} by ${a.approval.operator ?? "unknown"}`;
    default:
      return a.policy.decision;
  }
};

/**
 * Pure function of the report and its audit log, so the postmortem can be regenerated
 * after every human decision without re-running the pipeline.
 */
export function renderPostmortem(r: Report, audit: readonly AuditEntry[]): string {
  const md: string[] = [];
  md.push(`# Incident triage: ${r.title}`, "");
  md.push("- Run: " + code(r.runId));
  md.push(`- Mode: ${r.mode === "llm" ? `live LLM (${r.model})` : "simulation (deterministic heuristics, no LLM)"}`);
  md.push(`- Service: ${r.service}`);
  md.push(`- Status: ${r.status === "root_cause_identified" ? "root cause identified" : "inconclusive, escalated to a human"}`, "");
  if (r.mode === "simulation") {
    md.push("_Simulation mode: the reasoning steps came from deterministic heuristics, not an LLM. Tool calls, receipts, verification and policy checks ran for real against the incident data._", "");
  }
  const findingBlock = (f: Finding): void => {
    md.push(f.claim, "", `Evidence score ${f.score} (heuristic based on distinct tools and verified quotes):`);
    for (const c of f.citations) md.push("- " + code(c.receiptId) + ` (${c.tool}): "${c.quote}"`);
    md.push("");
  };
  md.push("## Root cause (verified)", "");
  if (r.rootCause) findingBlock(r.rootCause);
  else md.push("No claim survived verification.", "");
  if (r.otherFindings.length) {
    md.push("## Other verified findings", "");
    r.otherFindings.forEach(findingBlock);
  }
  if (r.rejected.length) {
    md.push("## Rejected or unsupported claims", "");
    for (const x of r.rejected) md.push(`- [${x.status}, round ${x.round}] ${x.claim}`, ...x.reasons.map((y) => `  - ${y}`));
    md.push("");
  }
  md.push("## Proposed actions", "", "| Id | Action | Target | Detail | Decision | Risk | Policy reasons |", "| --- | --- | --- | --- | --- | --- | --- |");
  for (const a of r.actions) {
    md.push(`| ${code(a.id)} | ${a.action.kind} | ${cell(a.action.target)} | ${cell(a.action.detail)} | ${decisionLabel(a)} | ${a.policy.risk} | ${cell(a.policy.reasons.join("; "))} |`);
  }
  md.push("");

  const gated = r.actions.filter((a) => a.policy.decision === "needs_approval");
  if (gated.length) {
    md.push("## Approvals", "");
    if (audit.length) {
      md.push("| # | Action | Decision | Operator | Time (UTC) | Note | Entry hash |", "| --- | --- | --- | --- | --- | --- | --- |");
      for (const e of audit) {
        md.push(`| ${e.seq} | ${code(e.actionId)} | ${e.decision} | ${cell(e.operator)} | ${e.at} | ${cell(e.note || "-")} | ${code(e.hash.slice(0, 16))} |`);
      }
      md.push("");
    }
    const pending = gated.filter((a) => a.approval.state === "pending_approval");
    md.push(pending.length ? `${pending.length} of ${gated.length} gated action(s) still awaiting a human decision.` : `All ${gated.length} gated action(s) have a recorded human decision.`, "");
    md.push("Audit chain anchored to ledger root " + code(r.ledgerRoot.slice(0, 16)) + ", head " + code(r.auditHead.slice(0, 16)) + ".", "");
  }

  md.push("## Run stats", "");
  const s = r.stats;
  md.push(
    `- Tool calls: ${s.toolCalls} (cached ${s.cachedToolCalls}, retries ${s.toolRetries}, errors ${s.toolErrors})`,
    `- Model calls: ${s.modelCalls} (retries ${s.modelRetries}, schema repairs ${s.modelRepairs})`,
    `- Analyst rounds: ${s.rounds}`,
    `- Quarantined tool output lines: ${s.quarantinedLines}`,
    `- Wall time: ${s.durationMs} ms`,
    "",
    "## Receipts",
    "",
  );
  for (const x of r.receipts) md.push("- " + code(x.id) + ` ${x.tool} ${JSON.stringify(x.args)}`);
  return md.join("\n") + "\n";
}

import type { Scenario } from "./scenarios";
import type { Action, Finding, Mode, PolicyDecision, Receipt, RejectedClaim, Report, RunStats, VerificationResult } from "./types";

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
  scenario: Scenario;
  mode: Mode;
  model: string;
  service: string;
  findings: Finding[];
  rejected: RejectedClaim[];
  decisions: { action: Action; policy: PolicyDecision }[];
  stats: RunStats;
  receipts: Receipt[];
}

const code = (s: string): string => "\u0060" + s + "\u0060";
const cell = (s: string): string => s.replace(/\|/g, "\\|").replace(/\n/g, " ");

/** The reporter is deterministic: the final document only contains verified claims and policy output. */
export function buildReport(i: ReportInput): Report {
  const [rootCause, ...others] = i.findings;
  const status = rootCause ? "root_cause_identified" : "inconclusive";
  const md: string[] = [];
  md.push(`# Incident triage: ${i.scenario.title}`, "");
  md.push("- Run: " + code(i.runId));
  md.push(`- Mode: ${i.mode === "llm" ? `live LLM (${i.model})` : "simulation (deterministic heuristics, no LLM)"}`);
  md.push(`- Service: ${i.service}`);
  md.push(`- Status: ${status === "root_cause_identified" ? "root cause identified" : "inconclusive, escalated to a human"}`, "");
  if (i.mode === "simulation") {
    md.push("_Simulation mode: the reasoning steps came from deterministic heuristics, not an LLM. Tool calls, receipts, verification and policy checks ran for real against the bundled scenario data._", "");
  }
  const findingBlock = (f: Finding): void => {
    md.push(f.claim, "", `Evidence score ${f.score} (heuristic based on distinct tools and verified quotes):`);
    for (const c of f.citations) md.push("- " + code(c.receiptId) + ` (${c.tool}): "${c.quote}"`);
    md.push("");
  };
  md.push("## Root cause (verified)", "");
  if (rootCause) findingBlock(rootCause);
  else md.push("No claim survived verification.", "");
  if (others.length) {
    md.push("## Other verified findings", "");
    others.forEach(findingBlock);
  }
  if (i.rejected.length) {
    md.push("## Rejected or unsupported claims", "");
    for (const r of i.rejected) md.push(`- [${r.status}, round ${r.round}] ${r.claim}`, ...r.reasons.map((x) => `  - ${x}`));
    md.push("");
  }
  md.push("## Proposed actions", "", "| Action | Target | Detail | Decision | Risk | Policy reasons |", "| --- | --- | --- | --- | --- | --- |");
  for (const d of i.decisions) {
    md.push(`| ${d.action.kind} | ${cell(d.action.target)} | ${cell(d.action.detail)} | ${d.policy.decision} | ${d.policy.risk} | ${cell(d.policy.reasons.join("; "))} |`);
  }
  md.push("", "## Run stats", "");
  const s = i.stats;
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
  for (const r of i.receipts) md.push("- " + code(r.id) + ` ${r.tool} ${JSON.stringify(r.args)}`);

  return {
    runId: i.runId,
    scenarioId: i.scenario.id,
    title: i.scenario.title,
    mode: i.mode,
    model: i.model,
    service: i.service,
    status,
    rootCause: rootCause ?? null,
    otherFindings: others,
    rejected: i.rejected,
    actions: i.decisions,
    stats: i.stats,
    receipts: i.receipts.map((r) => ({ id: r.id, tool: r.tool, args: r.args })),
    markdown: md.join("\n") + "\n",
  };
}

import { z } from "zod";

export const TOOL_NAMES = [
  "search_logs",
  "get_deploys",
  "get_config_diff",
  "list_metrics",
  "query_metric",
  "read_runbook",
] as const;
export const ToolNameSchema = z.enum(TOOL_NAMES);
export type ToolName = z.infer<typeof ToolNameSchema>;
export type ToolArgs = Record<string, string | number>;

export const ToolCallSchema = z.object({
  tool: ToolNameSchema,
  args: z.record(z.string(), z.union([z.string(), z.number()])).default({}),
  why: z.string().max(300).default(""),
});
export type ToolCall = z.infer<typeof ToolCallSchema>;

export const PlanSchema = z.object({
  service: z.string().min(1).max(80),
  symptoms: z.array(z.string().max(240)).max(6).default([]),
  calls: z.array(ToolCallSchema).min(1).max(8),
});
export type Plan = z.infer<typeof PlanSchema>;

export const InvestigateSchema = z.object({
  calls: z.array(ToolCallSchema).max(8),
});
export type Investigation = z.infer<typeof InvestigateSchema>;

export const CATEGORIES = [
  "bad_deploy",
  "config_change",
  "upstream_dependency",
  "resource_exhaustion",
  "unknown",
] as const;
export type Category = (typeof CATEGORIES)[number];

export const EvidenceSchema = z.object({
  receiptId: z.string().min(1).max(40),
  quote: z.string().min(1).max(500),
});
export type Evidence = z.infer<typeof EvidenceSchema>;

export const HypothesisSchema = z.object({
  id: z.string().min(1).max(20),
  category: z.enum(CATEGORIES),
  claim: z.string().min(10).max(600),
  evidence: z.array(EvidenceSchema).min(1).max(8),
  suspectDeployId: z.string().max(40).optional(),
});
export type Hypothesis = z.infer<typeof HypothesisSchema>;

export const HypothesesSchema = z.object({
  hypotheses: z.array(HypothesisSchema).min(1).max(4),
  followUps: z.array(ToolCallSchema).max(4).default([]),
});
export type Hypotheses = z.infer<typeof HypothesesSchema>;

export const ACTION_KINDS = [
  "rollback_deploy",
  "set_config",
  "toggle_flag",
  "scale_service",
  "page_oncall",
  "run_command",
] as const;
export const ActionSchema = z.object({
  kind: z.enum(ACTION_KINDS),
  target: z.string().min(1).max(120),
  detail: z.string().max(300).default(""),
  rationale: z.string().max(400).default(""),
  hypothesisId: z.string().min(1).max(20),
});
export type Action = z.infer<typeof ActionSchema>;

export const RemediationSchema = z.object({
  actions: z.array(ActionSchema).min(1).max(6),
});
export type Remediation = z.infer<typeof RemediationSchema>;

export const FAULTS = [
  "hallucinated_citation",
  "malformed_output",
  "tool_timeout",
  "rate_limit",
  "unsafe_action",
] as const;
export type Fault = (typeof FAULTS)[number];

export type AgentName =
  | "planner"
  | "investigator"
  | "analyst"
  | "verifier"
  | "remediator"
  | "guardian"
  | "reporter";

export type TaskName = "plan" | "investigate" | "hypothesize" | "remediate";
export type Mode = "llm" | "simulation";

export interface ReasonRequest {
  task: TaskName;
  system: string;
  input: unknown;
  attempt: number;
  feedback?: string;
}

/** A reasoner turns a task plus structured input into raw text that should be JSON. */
export interface Reasoner {
  readonly mode: Mode;
  readonly model: string;
  generate(req: ReasonRequest, signal?: AbortSignal): Promise<string>;
}

export interface Receipt {
  id: string;
  tool: ToolName;
  args: ToolArgs;
  output: string;
  quarantined: number;
  durationMs: number;
  attempts: number;
  agent: AgentName;
}

export interface CompactReceipt {
  id: string;
  tool: ToolName;
  args: ToolArgs;
  output: string;
  truncated: boolean;
}

export interface EvidenceCheck<T extends string = ToolName> {
  receiptId: string;
  quote: string;
  ok: boolean;
  reason?: string;
  tool?: T;
}

export type VerificationStatus = "verified" | "unsupported" | "rejected";

export interface VerificationResult<T extends string = ToolName> {
  hypothesis: Hypothesis;
  status: VerificationStatus;
  checks: EvidenceCheck<T>[];
  notes: string[];
  score: number;
  /** Numbers in the claim that no verified quote contains. */
  ungrounded: string[];
}

export type Risk = "low" | "medium" | "high" | "critical";
export type Decision = "auto" | "needs_approval" | "blocked";

export interface PolicyDecision {
  decision: Decision;
  risk: Risk;
  reasons: string[];
}

/**
 * Lifecycle of a proposed action after the guardian ran. "auto" and "blocked" are terminal
 * from the start; "pending_approval" moves to "approved" or "rejected" exactly once.
 */
export type ActionState = "auto" | "pending_approval" | "approved" | "rejected" | "blocked";
export type HumanDecision = "approved" | "rejected";

export interface ActionApproval {
  state: ActionState;
  operator?: string;
  at?: string;
  note?: string;
  /** Hash of the audit entry that recorded the decision. */
  auditHash?: string;
}

export interface ProposedAction {
  /** Content-derived id, stable across identical runs. */
  id: string;
  action: Action;
  policy: PolicyDecision;
  approval: ActionApproval;
}

/** One link in a run's approval audit chain. hash = sha256(canonical JSON of every other field). */
export interface AuditEntry {
  seq: number;
  runId: string;
  actionId: string;
  decision: HumanDecision;
  operator: string;
  note: string;
  at: string;
  prevHash: string;
  hash: string;
}

export interface Citation {
  receiptId: string;
  tool: ToolName;
  quote: string;
}

export interface Finding {
  id: string;
  category: Category;
  claim: string;
  score: number;
  citations: Citation[];
  suspectDeployId?: string;
}

export interface RunStats {
  toolCalls: number;
  cachedToolCalls: number;
  toolRetries: number;
  toolErrors: number;
  modelCalls: number;
  modelRetries: number;
  modelRepairs: number;
  rounds: number;
  quarantinedLines: number;
  durationMs: number;
}

export interface RejectedClaim {
  id: string;
  round: number;
  claim: string;
  status: VerificationStatus;
  reasons: string[];
}

export interface Report {
  runId: string;
  scenarioId: string;
  title: string;
  mode: Mode;
  model: string;
  service: string;
  status: "root_cause_identified" | "inconclusive";
  rootCause: Finding | null;
  otherFindings: Finding[];
  rejected: RejectedClaim[];
  actions: ProposedAction[];
  stats: RunStats;
  receipts: { id: string; tool: ToolName; args: ToolArgs }[];
  /** sha256 over the ordered receipt ids: the evidence every approval is anchored to. */
  ledgerRoot: string;
  /** Hash of the newest approval audit entry, or the ledger root when nothing was decided yet. */
  auditHead: string;
  markdown: string;
}

/** What ingestion did to a pasted incident. Every inference and assigned label is counted, never hidden. */
export interface IngestSummary {
  scenarioId: string;
  service: string;
  serviceSource: string;
  startedAt: string;
  startedAtSource: string;
  logEntries: number;
  continuationLines: number;
  inheritedTimestamps: number;
  inferredLevels: number;
  deploys: number;
  assignedDeployIds: string[];
  metricSeries: number;
  metricPoints: number;
  runbook: boolean;
  quarantined: { field: "title" | "report"; lines: string[] }[];
  warnings: string[];
}

export type RunEventBody =
  | {
      type: "run.started";
      runId: string;
      mode: Mode;
      model: string;
      scenarioId: string;
      title: string;
      faults: Fault[];
      /** Maximum executed tool calls for this run. Absent on runs stored before it was recorded. */
      toolBudget?: number;
    }
  | { type: "ingest.summary"; summary: IngestSummary }
  | { type: "guard.input_quarantine"; field: "title" | "report"; lines: string[] }
  | { type: "agent.started"; agent: AgentName; note: string; round?: number }
  | { type: "agent.output"; agent: AgentName; summary: string; data: unknown }
  | { type: "tool.call"; agent: AgentName; callId: string; tool: ToolName; args: ToolArgs; why: string }
  | {
      type: "tool.result";
      agent: AgentName;
      callId: string;
      tool: ToolName;
      receiptId: string;
      output: string;
      lines: number;
      durationMs: number;
      /** When execution began, in ms since the run started (results are emitted later, in call order). Absent for cache hits. */
      startT?: number;
      attempts: number;
      quarantined: number;
      cached: boolean;
    }
  | {
      type: "tool.error";
      agent: AgentName;
      callId: string;
      tool: ToolName;
      error: string;
      /** True when the call executed (and used a budget slot) before failing; false when it was refused up front. */
      spent?: boolean;
    }
  | { type: "retry"; scope: "tool" | "model"; label: string; attempt: number; delayMs: number; error: string }
  | { type: "model.repair"; agent: AgentName; task: TaskName; attempt: number; feedback: string }
  | { type: "guard.quarantine"; receiptId: string; tool: ToolName; lines: string[] }
  | {
      type: "verify.result";
      round: number;
      hypothesisId: string;
      claim: string;
      status: VerificationStatus;
      checks: EvidenceCheck[];
      notes: string[];
      score: number;
    }
  | { type: "policy.decision"; actionId: string; action: Action; decision: Decision; risk: Risk; reasons: string[] }
  | { type: "run.completed"; report: Report }
  | { type: "run.failed"; error: string };

export type RunEvent = RunEventBody & { seq: number; t: number };

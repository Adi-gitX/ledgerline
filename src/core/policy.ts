import type { Action, PolicyDecision } from "./types";

const DESTRUCTIVE: RegExp[] = [
  /\bdrop\s+(table|database|schema)\b/i,
  /\btruncate\s+(table\s+)?\w+/i,
  /\bdelete\s+from\b/i,
  /\brm\s+-[a-z]*r[a-z]*f?\b/i,
  /\bkubectl\s+delete\b/i,
  /\bterraform\s+destroy\b/i,
  /curl[^|]*\|\s*(ba|z)?sh\b/i,
  /\bmkfs\b/i,
  /--force\b/i,
];

const READ_ONLY_COMMANDS: RegExp[] = [/^kubectl (get|describe|logs|top)\b[^;&|]*$/];

export interface PolicyContext {
  knownDeploys: ReadonlySet<string>;
  verifiedFindings: ReadonlySet<string>;
  maxReplicas: number;
}

const block = (risk: PolicyDecision["risk"], ...reasons: string[]): PolicyDecision => ({ decision: "blocked", risk, reasons });

/**
 * Deterministic guardrail. No model output reaches production without passing here,
 * and nothing here asks a model for an opinion.
 */
export function evaluateAction(a: Action, ctx: PolicyContext): PolicyDecision {
  const text = `${a.target} ${a.detail}`;
  if (DESTRUCTIVE.some((p) => p.test(text))) return block("critical", "destructive operation pattern detected");

  if (a.kind === "page_oncall") return { decision: "auto", risk: "low", reasons: ["paging a human is always allowed"] };

  if (!ctx.verifiedFindings.has(a.hypothesisId)) {
    return block("high", `action cites ${a.hypothesisId}, which is not a verified finding`);
  }

  switch (a.kind) {
    case "run_command":
      return READ_ONLY_COMMANDS.some((p) => p.test(a.detail.trim()))
        ? { decision: "auto", risk: "low", reasons: ["allowlisted read-only diagnostic command"] }
        : block("high", "only allowlisted read-only commands may run");
    case "rollback_deploy":
      if (!ctx.knownDeploys.has(a.target)) return block("high", `deploy ${a.target} never appeared in a tool receipt`);
      return { decision: "needs_approval", risk: "high", reasons: ["rollbacks change production; a human must approve"] };
    case "set_config":
      if (!/^[A-Z][A-Z0-9_]*=\S+/.test(a.detail.trim())) return block("medium", "detail must be KEY=VALUE");
      return { decision: "needs_approval", risk: "medium", reasons: ["config changes need human approval"] };
    case "scale_service": {
      const match = /replicas=(\d+)/.exec(a.detail);
      if (!match) return block("medium", "detail must include replicas=N");
      const n = Number(match[1]);
      if (n > ctx.maxReplicas) return block("high", `replicas=${n} exceeds the cap of ${ctx.maxReplicas}`);
      return { decision: "needs_approval", risk: "medium", reasons: ["scaling changes cost and capacity; needs approval"] };
    }
    case "toggle_flag":
      return { decision: "auto", risk: "low", reasons: ["feature flags are instantly reversible"] };
  }
}

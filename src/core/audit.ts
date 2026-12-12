import { canonicalJson, sha256Hex } from "./hash";
import { renderPostmortem } from "./report";
import { deriveStatus, type RunRecord } from "./store";
import type { AuditEntry, HumanDecision, ProposedAction } from "./types";

export interface DecisionInput {
  actionId: string;
  decision: HumanDecision;
  operator: string;
  note: string;
}

export type DecisionOutcome =
  | { ok: true; record: RunRecord; entry: AuditEntry }
  | { ok: false; status: 404 | 409; error: string; action?: ProposedAction };

export function hashEntry(e: Omit<AuditEntry, "hash">): Promise<string> {
  return sha256Hex(`ledgerline/audit/v1\n${canonicalJson(e)}`);
}

export interface ChainCheck {
  valid: boolean;
  /** seq of the first entry that fails, when invalid. */
  brokenAt?: number;
  reason?: string;
}

/**
 * Recomputes every link. The first entry must point at the ledger root, every entry at its
 * predecessor's hash, sequence numbers must be contiguous, and each stored hash must match
 * its content. Editing, reordering, inserting or deleting any entry breaks the chain.
 */
export async function verifyAuditChain(ledgerRoot: string, audit: readonly AuditEntry[]): Promise<ChainCheck> {
  let prev = ledgerRoot;
  for (const [i, e] of audit.entries()) {
    if (e.seq !== i + 1) return { valid: false, brokenAt: e.seq, reason: `expected seq ${i + 1}, found ${e.seq}` };
    if (e.prevHash !== prev) return { valid: false, brokenAt: e.seq, reason: "prevHash does not match the previous entry" };
    const { hash, ...rest } = e;
    if ((await hashEntry(rest)) !== hash) return { valid: false, brokenAt: e.seq, reason: "entry content does not match its hash" };
    prev = hash;
  }
  return { valid: true };
}

/**
 * Applies one human decision to a stored run. Pure apart from hashing: it returns the next
 * record and never mutates the input. Callers persist the result inside RunStore.transact.
 */
export async function applyDecision(record: RunRecord, input: DecisionInput, at: string): Promise<DecisionOutcome> {
  const report = record.report;
  if (!report) {
    const why = record.status === "running" ? "run has not finished yet" : `run ${record.status}, there is nothing to decide`;
    return { ok: false, status: 409, error: why };
  }
  const action = report.actions.find((a) => a.id === input.actionId);
  if (!action) return { ok: false, status: 404, error: `action ${input.actionId} does not exist in run ${record.id}` };

  switch (action.approval.state) {
    case "blocked":
      return { ok: false, status: 409, error: `action ${action.id} was blocked by the guardian and can never be approved: ${action.policy.reasons.join("; ")}`, action };
    case "auto":
      return { ok: false, status: 409, error: `action ${action.id} is auto-approved by policy and needs no human decision`, action };
    case "approved":
    case "rejected":
      return { ok: false, status: 409, error: `action ${action.id} was already ${action.approval.state} by ${action.approval.operator} at ${action.approval.at}`, action };
    case "pending_approval":
      break;
  }

  const chain = await verifyAuditChain(report.ledgerRoot, record.audit);
  if (!chain.valid) return { ok: false, status: 409, error: `audit chain is broken at entry ${chain.brokenAt} (${chain.reason}); refusing to append` };

  const body: Omit<AuditEntry, "hash"> = {
    seq: record.audit.length + 1,
    runId: record.id,
    actionId: action.id,
    decision: input.decision,
    operator: input.operator,
    note: input.note,
    at,
    prevHash: record.audit.at(-1)?.hash ?? report.ledgerRoot,
  };
  const entry: AuditEntry = { ...body, hash: await hashEntry(body) };
  const audit = [...record.audit, entry];

  const actions = report.actions.map((a) =>
    a.id === action.id ? { ...a, approval: { state: input.decision, operator: input.operator, at, note: input.note, auditHash: entry.hash } } : a,
  );
  const nextReport = { ...report, actions, auditHead: entry.hash };
  nextReport.markdown = renderPostmortem(nextReport, audit);

  const next: RunRecord = { ...record, report: nextReport, audit, updatedAt: at };
  next.status = deriveStatus(next);
  return { ok: true, record: next, entry };
}

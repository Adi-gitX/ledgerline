import type { QuoteSource } from "./receipts";
import type { EvidenceCheck, Hypothesis, ToolName, VerificationResult } from "./types";

const NUM_RE = /\d+(?:\.\d+)?/g;
export const MIN_VERIFIED_QUOTES = 2;
export const MIN_DISTINCT_TOOLS = 2;

/**
 * Deterministic critic. It never asks a model whether a claim "looks right".
 * 1. every quote must exist verbatim in the receipt it cites
 * 2. every number in the claim must appear in a verified quote
 * 3. a named suspect deploy must appear in a verified quote
 * 4. at least two verified quotes from two different tools (corroboration)
 */
export function verifyHypothesis<T extends string = ToolName>(h: Hypothesis, ledger: QuoteSource<T>, opts: { final: boolean }): VerificationResult<T> {
  const checks: EvidenceCheck<T>[] = h.evidence.map((ev) => {
    const r = ledger.verifyQuote(ev.receiptId, ev.quote);
    const check: EvidenceCheck<T> = { receiptId: ev.receiptId, quote: ev.quote, ok: r.ok };
    if (r.reason) check.reason = r.reason;
    if (r.tool) check.tool = r.tool;
    return check;
  });
  const good = checks.filter((c) => c.ok);
  const failed = checks.filter((c) => !c.ok);
  const notes: string[] = failed.map((c) => `evidence from ${c.receiptId} failed: ${c.reason}`);

  const groundedNumbers = new Set(good.flatMap((c) => c.quote.match(NUM_RE) ?? []));
  const ungrounded = [...new Set(h.claim.match(NUM_RE) ?? [])].filter((n) => !groundedNumbers.has(n));
  if (ungrounded.length) notes.push(`claim states numbers that no verified quote contains: ${ungrounded.join(", ")}`);

  const suspectProblem = !!h.suspectDeployId && !good.some((c) => c.quote.includes(h.suspectDeployId as string));
  if (suspectProblem) notes.push(`suspect deploy ${h.suspectDeployId} is not named in any verified quote`);

  const tools = new Set(good.map((c) => c.tool));
  const score = Math.round(Math.min(1, 0.25 * tools.size + 0.1 * good.length) * 100) / 100;
  const hasProblems = failed.length > 0 || ungrounded.length > 0 || suspectProblem;

  if (hasProblems && !opts.final) return { hypothesis: h, status: "rejected", checks, notes, score, ungrounded };
  if (hasProblems && (ungrounded.length > 0 || suspectProblem)) {
    return { hypothesis: h, status: "unsupported", checks, notes: [...notes, "final round: claim text cannot be trusted as written"], score, ungrounded };
  }
  if (good.length < MIN_VERIFIED_QUOTES || tools.size < MIN_DISTINCT_TOOLS) {
    notes.push(`needs ${MIN_VERIFIED_QUOTES}+ verified quotes from ${MIN_DISTINCT_TOOLS}+ different tools, has ${good.length} from ${tools.size}`);
    return { hypothesis: h, status: "unsupported", checks, notes, score, ungrounded };
  }
  if (failed.length) notes.push("final round: failed evidence dropped, remaining evidence still corroborates the claim");
  return { hypothesis: h, status: "verified", checks, notes, score, ungrounded };
}

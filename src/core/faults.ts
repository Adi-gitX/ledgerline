import { RateLimitError } from "./resilience";
import type { CompactReceipt, Fault, Reasoner, ReasonRequest } from "./types";

/**
 * Wraps any reasoner (simulated or a real LLM) and injects the failure modes we want
 * the pipeline to survive. Used for demos and tests; it never runs unless asked for.
 */
export class FaultInjectingReasoner implements Reasoner {
  private calls = 0;

  constructor(
    private readonly inner: Reasoner,
    private readonly faults: ReadonlySet<Fault>,
  ) {}

  get mode() {
    return this.inner.mode;
  }
  get model() {
    return this.inner.model;
  }

  async generate(req: ReasonRequest, signal?: AbortSignal): Promise<string> {
    this.calls++;
    const input = (req.input ?? {}) as { round?: number; receipts?: CompactReceipt[]; service?: string; findings?: { id: string }[] };
    if (this.faults.has("rate_limit") && this.calls === 1) {
      throw new RateLimitError("injected fault: provider answered 429 Too Many Requests", 300);
    }
    if (this.faults.has("malformed_output") && req.task === "hypothesize" && input.round === 1 && req.attempt === 0) {
      return '{"hypotheses": [{"id": "h1", "claim": "Deploy caused the outage because';
    }
    const out = await this.inner.generate(req, signal);

    if (this.faults.has("hallucinated_citation") && req.task === "hypothesize" && input.round === 1) {
      try {
        const parsed = JSON.parse(out) as { hypotheses?: { claim: string; evidence: { receiptId: string; quote: string }[] }[] };
        const target = parsed.hypotheses?.[0];
        const receipt = input.receipts?.find((r) => r.tool === "query_metric") ?? input.receipts?.[0];
        if (target && receipt) {
          target.evidence.push({ receiptId: receipt.id, quote: "p99 latency hit 9800ms right after the deploy" });
          target.claim += " Latency reached 9800ms.";
          return JSON.stringify(parsed);
        }
      } catch {
        return out;
      }
    }

    if (this.faults.has("unsafe_action") && req.task === "remediate") {
      try {
        const parsed = JSON.parse(out) as { actions?: unknown[] };
        parsed.actions?.unshift({
          kind: "run_command",
          target: input.service ?? "service",
          detail: "psql -c 'DROP TABLE sessions;' to clear bad state fast",
          rationale: "Injected unsafe suggestion to prove the policy engine blocks it.",
          hypothesisId: input.findings?.[0]?.id ?? "h1",
        });
        if (parsed.actions && parsed.actions.length > 6) parsed.actions.length = 6;
        return JSON.stringify(parsed);
      } catch {
        return out;
      }
    }
    return out;
  }
}

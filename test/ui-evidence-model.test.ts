import { describe, expect, it } from "vitest";
import { receiptUse } from "../web/src/graph";
import { replay, type EntryCat } from "../web/src/model";
import { makeRecord, ofType } from "./helpers";

/**
 * The redesigned inspector, trace filters and pipeline rail read these fields straight from the
 * run model. They must come from events, agree with the stored report, and never be inferred.
 */
describe("UI evidence model (verdicts, receipt provenance, trace categories)", () => {
  it("keeps the latest verdict per hypothesis, in agreement with the report", async () => {
    const r = await makeRecord("checkout-5xx", ["hallucinated_citation"]);
    const v = replay(r.events);
    const rc = r.report!.rootCause!;
    expect(v.verdicts[rc.id]?.status).toBe("verified");
    expect(v.verdicts[rc.id]?.score).toBe(rc.score);
    expect(v.verdicts[rc.id]?.checks.every((c) => c.ok)).toBe(true);
    // A revised claim keeps its id, so a rejection is superseded only by a later round's verdict.
    for (const x of r.report!.rejected) {
      const latest = v.verdicts[x.id]!;
      expect(latest.status !== "verified" || latest.round > x.round).toBe(true);
    }
    // Every verdict the verifier emitted is accounted for, and nothing else.
    expect(new Set(Object.keys(v.verdicts))).toEqual(new Set(ofType(r.events, "verify.result").map((e) => e.hypothesisId)));
  });

  it("gives every receipt the arguments, timing and attempts of the call that produced it", async () => {
    const r = await makeRecord("checkout-5xx", ["tool_timeout"]);
    const v = replay(r.events);
    const calls = new Map(ofType(r.events, "tool.call").map((e) => [e.callId, e]));
    for (const res of ofType(r.events, "tool.result").filter((e) => !e.cached)) {
      const rec = v.receipts[res.receiptId]!;
      expect(rec.tool).toBe(res.tool);
      expect(rec.args).toEqual(calls.get(res.callId)!.args);
      expect(rec.lines).toBe(res.lines);
      if (rec.t === res.t) {
        expect(rec.durationMs).toBe(res.durationMs);
        expect(rec.attempts).toBe(res.attempts);
      }
    }
    expect(Object.values(v.receipts).some((rec) => rec.attempts > 1)).toBe(true);
  });

  it("files every trace row under a category the filters know, with the event clock", async () => {
    const r = await makeRecord("checkout-5xx", ["hallucinated_citation", "malformed_output", "tool_timeout", "unsafe_action"]);
    const v = replay(r.events);
    const cats: EntryCat[] = ["run", "agent", "tool", "verify", "policy", "guard"];
    expect(v.entries.length).toBe(r.events.length);
    for (const e of v.entries) {
      expect(cats).toContain(e.cat);
      expect(typeof e.t).toBe("number");
    }
    expect(v.entries.filter((e) => e.cat === "verify").length).toBe(ofType(r.events, "verify.result").length);
    expect(v.entries.filter((e) => e.cat === "policy").length).toBe(ofType(r.events, "policy.decision").length);
    for (const e of v.entries.filter((x) => x.receiptId)) expect(e.title).toContain(e.receiptId!);
    // Problems = warn or bad rows: at least the rejection, the timeout retry, the repair and the block.
    expect(v.entries.filter((e) => e.kind === "warn" || e.kind === "bad").length).toBeGreaterThanOrEqual(4);
  });

  it("marks on the ledger rail only receipts a verified claim actually rests on", async () => {
    const r = await makeRecord("checkout-5xx", ["hallucinated_citation"]);
    const v = replay(r.events);
    const { ticks, missing } = receiptUse(v);
    expect(ticks.map((t) => t.id)).toEqual(v.receiptOrder);
    const cited = new Set(r.report!.rootCause!.citations.map((c) => c.receiptId));
    for (const t of ticks.filter((x) => x.use === "verified")) expect(cited.has(t.id) || r.report!.otherFindings.some((f) => f.citations.some((c) => c.receiptId === t.id))).toBe(true);
    expect(ticks.some((t) => t.use === "verified")).toBe(true);
    const nonexistent = Object.values(v.verdicts).flatMap((x) => x.checks).filter((c) => !v.receipts[c.receiptId]).length;
    expect(missing).toBe(nonexistent);
  });
});

import { describe, expect, it } from "vitest";
import { ingestIncident } from "../src/core/ingest";
import { runIncident } from "../src/core/orchestrator";
import { SAMPLE_INCIDENT } from "../src/core/samples";
import { SimulationReasoner } from "../src/core/sim";
import { AGENT_ORDER, applyEvent, createView, graphLabel, replay } from "../web/src/model";
import { fast, makeRecord, ofType } from "./helpers";

describe("UI run model (shared by live streaming and replay)", () => {
  it("tracks the verifier retry loop on a hallucinated citation", async () => {
    const r = await makeRecord("checkout-5xx", ["hallucinated_citation"]);
    const v = replay(r.events);
    expect(v.phase).toBe("completed");
    expect(v.rounds).toBe(2);
    expect(v.rejectedByRound[1]).toBeGreaterThanOrEqual(1);
    expect(v.rejectedByRound[2] ?? 0).toBe(0);
    expect(v.verified).toBeGreaterThanOrEqual(1);
    expect(v.report?.status).toBe("root_cause_identified");
    expect(v.nodeNotes.reporter).toBe("root cause verified");
    expect(v.active).toBeNull();
    for (const a of AGENT_ORDER) expect(v.agents[a]).not.toBe("active");
  });

  it("keeps its counters equal to the report's own stats", async () => {
    const r = await makeRecord("checkout-5xx", ["hallucinated_citation", "malformed_output", "tool_timeout", "rate_limit", "unsafe_action"]);
    const v = replay(r.events);
    const s = r.report!.stats;
    expect(v.counters.tools).toBe(s.toolCalls);
    expect(v.counters.cached).toBe(s.cachedToolCalls);
    expect(v.counters.repairs).toBe(s.modelRepairs);
    expect(v.counters.retries).toBe(s.toolRetries + s.modelRetries);
    expect(v.counters.quarantined).toBe(s.quarantinedLines);
    expect(v.counters.rejected).toBe(r.report!.rejected.length);
    expect(v.policy.blocked).toBe(r.report!.actions.filter((a) => a.policy.decision === "blocked").length);
    expect(v.counters.blocked).toBe(v.policy.blocked);
    expect(v.receiptOrder.length).toBe(new Set(ofType(r.events, "tool.result").map((e) => e.receiptId)).size);
  });

  it("produces the same view whether events arrive one by one or are replayed", async () => {
    const r = await makeRecord("auth-oom", ["tool_timeout"]);
    const live = createView();
    for (const e of r.events) applyEvent(live, structuredClone(e));
    expect(JSON.parse(JSON.stringify(replay(r.events)))).toEqual(JSON.parse(JSON.stringify(live)));
  });

  it("records ingest and input quarantine for a pasted incident", async () => {
    const { scenario, summary } = await ingestIncident(SAMPLE_INCIDENT);
    const r = await runIncident({ scenario, reasoner: new SimulationReasoner(), ingest: summary, ...fast });
    const v = replay(r.events);
    expect(v.ingest?.service).toBe("orders");
    expect(v.inputQuarantined + v.counters.quarantined).toBeGreaterThanOrEqual(1);
    expect(v.report?.status).toBe("root_cause_identified");
    expect(graphLabel(v)).toContain("Run complete.");
  });

  it("builds a timeline from the server clock, with real tool execution windows", async () => {
    const r = await makeRecord("checkout-5xx", ["tool_timeout", "hallucinated_citation"]);
    const tl = replay(r.events).timeline;
    expect(tl.agents.map((a) => a.agent)).toEqual(ofType(r.events, "agent.started").map((e) => e.agent));
    for (const a of tl.agents) {
      expect(a.end).not.toBeNull();
      expect(a.end!).toBeGreaterThanOrEqual(a.start);
    }
    expect(tl.tools).toHaveLength(ofType(r.events, "tool.result").length);
    for (const t of tl.tools) expect(t.end).toBeGreaterThanOrEqual(t.start);
    // The hung metric query is retried, and its bar covers the timeout plus the backoff.
    const retried = tl.tools.find((t) => t.attempts > 1)!;
    expect(retried.tool).toBe("query_metric");
    expect(retried.end - retried.start).toBeGreaterThanOrEqual(fast.toolTimeoutMs);
    expect(tl.marks.some((m) => m.tone === "warn" && m.label.includes("retry"))).toBe(true);
    expect(tl.marks.some((m) => m.tone === "bad" && m.label.includes("rejected"))).toBe(true);
    expect(tl.elapsed).toBe(r.events.at(-1)!.t);
  });

  it("marks the active agent as warn when a run fails", () => {
    const v = createView();
    applyEvent(v, { type: "run.started", runId: "r", scenarioId: "s", title: "t", mode: "simulation", model: "m", faults: [], at: "" } as never);
    applyEvent(v, { type: "agent.started", agent: "planner", note: "Planning" } as never);
    applyEvent(v, { type: "run.failed", error: "boom" } as never);
    expect(v.phase).toBe("failed");
    expect(v.agents.planner).toBe("warn");
    expect(v.error).toBe("boom");
    expect(graphLabel(createView())).toBe("Agent execution graph, idle.");
  });
});

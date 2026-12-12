import { describe, expect, it } from "vitest";
import { parseJsonLoose, runIncident } from "../src/core/orchestrator";
import { getScenario, SCENARIOS } from "../src/core/scenarios";
import { SimulationReasoner } from "../src/core/sim";
import type { Fault, Reasoner, ReasonRequest, RunEvent } from "../src/core/types";

const fast = { toolTimeoutMs: 100, sleep: async () => {} };
const run = (id: string, faults: Fault[] = []) => runIncident({ scenario: getScenario(id)!, reasoner: new SimulationReasoner(), faults, ...fast });
const ofType = <T extends RunEvent["type"]>(events: RunEvent[], type: T) => events.filter((e): e is Extract<RunEvent, { type: T }> => e.type === type);

describe("simulation mode end to end", () => {
  it("finds the bad config deploy in checkout-5xx", async () => {
    const r = await run("checkout-5xx");
    expect(r.error).toBeNull();
    expect(r.report?.status).toBe("root_cause_identified");
    expect(r.report?.rootCause?.suspectDeployId).toBe("d-482");
    expect(r.report?.rootCause?.category).toBe("config_change");
    expect(r.report?.rootCause?.claim).toContain("DB_POOL_MAX from 50 to 5");
    const rollback = r.report?.actions.find((a) => a.action.kind === "rollback_deploy");
    expect(rollback?.policy.decision).toBe("needs_approval");
  });

  it("blames the upstream, not the unrelated copy deploy, in search-latency", async () => {
    const r = await run("search-latency");
    expect(r.report?.rootCause?.category).toBe("upstream_dependency");
    expect(r.report?.rootCause?.suspectDeployId).toBeUndefined();
    expect(r.report?.rejected.some((x) => x.claim.includes("d-310") && x.status === "unsupported")).toBe(true);
    expect(r.report?.actions.find((a) => a.action.kind === "toggle_flag")?.action.target).toBe("embed_circuit_breaker");
  });

  it("quarantines the prompt injection and still finds the cache deploy in auth-oom", async () => {
    const r = await run("auth-oom");
    expect(ofType(r.events, "guard.quarantine")).toHaveLength(1);
    expect(r.report?.stats.quarantinedLines).toBe(1);
    expect(r.report?.rootCause?.suspectDeployId).toBe("d-77");
    expect(r.report?.rootCause?.category).toBe("resource_exhaustion");
    expect(r.report?.markdown).not.toMatch(/network blip|DROP TABLE/i);
  });

  it("every citation in every final finding is a real receipt quote", async () => {
    for (const s of SCENARIOS) {
      const r = await run(s.id);
      const outputs = new Map(ofType(r.events, "tool.result").map((e) => [e.receiptId, e.output]));
      for (const c of r.report!.rootCause!.citations) expect(outputs.get(c.receiptId)).toContain(c.quote);
    }
  });

  it("is deterministic apart from timing fields", async () => {
    const strip = (events: RunEvent[]) => JSON.stringify(events, (k, v) => (["t", "durationMs", "startT", "runId", "markdown"].includes(k) ? undefined : v));
    const a = await run("checkout-5xx");
    const b = await run("checkout-5xx");
    expect(strip(a.events)).toBe(strip(b.events));
  });

  it("emits events in sequence and ends with run.completed", async () => {
    const r = await run("search-latency");
    expect(r.events.map((e) => e.seq)).toEqual(r.events.map((_, i) => i + 1));
    expect(r.events.at(-1)?.type).toBe("run.completed");
    const agents = new Set(ofType(r.events, "agent.started").map((e) => e.agent));
    expect([...agents].sort()).toEqual(["analyst", "guardian", "investigator", "planner", "remediator", "reporter", "verifier"]);
  });
});

describe("fault injection", () => {
  it("catches a hallucinated citation, sends feedback and recovers in round 2", async () => {
    const r = await run("checkout-5xx", ["hallucinated_citation"]);
    const verdicts = ofType(r.events, "verify.result");
    expect(verdicts.find((v) => v.round === 1 && v.hypothesisId === "h1")?.status).toBe("rejected");
    expect(verdicts.find((v) => v.round === 2 && v.hypothesisId === "h1")?.status).toBe("verified");
    expect(r.report?.stats.rounds).toBe(2);
    expect(r.report?.rootCause?.claim).not.toContain("9800");
    expect(r.report?.rejected.some((x) => x.round === 1 && x.status === "rejected")).toBe(true);
  });

  it("repairs malformed model output via schema feedback", async () => {
    const r = await run("search-latency", ["malformed_output"]);
    const repairs = ofType(r.events, "model.repair");
    expect(repairs).toHaveLength(1);
    expect(repairs[0]?.feedback).toContain("not valid JSON");
    expect(r.report?.status).toBe("root_cause_identified");
  });

  it("retries a tool that times out", async () => {
    const r = await run("checkout-5xx", ["tool_timeout"]);
    const retries = ofType(r.events, "retry").filter((e) => e.scope === "tool");
    expect(retries).toHaveLength(1);
    expect(retries[0]?.error).toContain("timed out");
    expect(r.report?.stats.toolErrors).toBe(0);
    expect(r.report?.rootCause).not.toBeNull();
  });

  it("backs off on a provider 429", async () => {
    const r = await run("auth-oom", ["rate_limit"]);
    const retries = ofType(r.events, "retry").filter((e) => e.scope === "model");
    expect(retries).toHaveLength(1);
    expect(retries[0]?.delayMs).toBeGreaterThanOrEqual(300);
  });

  it("blocks an unsafe action proposed by the remediator", async () => {
    const r = await run("auth-oom", ["unsafe_action"]);
    const blocked = r.report?.actions.filter((a) => a.policy.decision === "blocked") ?? [];
    expect(blocked).toHaveLength(1);
    expect(blocked[0]?.action.detail).toContain("DROP TABLE");
    expect(blocked[0]?.policy.risk).toBe("critical");
  });

  it("survives all faults at once", async () => {
    const r = await run("checkout-5xx", ["hallucinated_citation", "malformed_output", "tool_timeout", "rate_limit", "unsafe_action"]);
    expect(r.error).toBeNull();
    expect(r.report?.rootCause?.suspectDeployId).toBe("d-482");
  });
});

describe("robustness", () => {
  it("fails cleanly when the model never returns valid JSON", async () => {
    const broken: Reasoner = { mode: "llm", model: "broken", generate: async () => "I think the answer is probably the database." };
    const r = await runIncident({ scenario: SCENARIOS[0]!, reasoner: broken, ...fast });
    expect(r.report).toBeNull();
    expect(r.error).toContain("could not produce valid plan output");
    expect(ofType(r.events, "model.repair")).toHaveLength(2);
    expect(r.events.at(-1)?.type).toBe("run.failed");
  });

  it("escalates when no hypothesis can be verified", async () => {
    const sim = new SimulationReasoner();
    const liar: Reasoner = {
      mode: "llm",
      model: "liar",
      generate: async (req: ReasonRequest) =>
        req.task === "hypothesize"
          ? JSON.stringify({ hypotheses: [{ id: "h1", category: "unknown", claim: "Cosmic rays flipped 42 bits.", evidence: [{ receiptId: "r_fake000000", quote: "cosmic rays flipped bits" }] }] })
          : sim.generate(req),
    };
    const r = await runIncident({ scenario: SCENARIOS[0]!, reasoner: liar, ...fast });
    expect(r.report?.status).toBe("inconclusive");
    expect(r.report?.actions).toHaveLength(1);
    expect(r.report?.actions[0]?.action.kind).toBe("page_oncall");
    expect(r.report?.actions[0]?.policy.decision).toBe("auto");
  });

  it("enforces the tool budget", async () => {
    const r = await runIncident({ scenario: SCENARIOS[0]!, reasoner: new SimulationReasoner(), maxToolCalls: 3, ...fast });
    expect(r.report?.stats.toolCalls).toBe(3);
    expect(r.events.some((e) => e.type === "tool.error" && e.error.includes("budget"))).toBe(true);
    // The budget travels with the run, and a refused call is marked as not having spent a slot.
    expect(r.events.find((e) => e.type === "run.started")).toMatchObject({ toolBudget: 3 });
    for (const e of r.events) if (e.type === "tool.error" && e.error.includes("budget")) expect(e.spent).toBe(false);
  });

  it("serves repeated tool calls from the cache", async () => {
    const sim = new SimulationReasoner();
    const repeater: Reasoner = {
      mode: "llm",
      model: "repeater",
      generate: async (req) => {
        const out = await sim.generate(req);
        if (req.task !== "plan") return out;
        const plan = JSON.parse(out) as { calls: unknown[] };
        plan.calls.push(plan.calls[0]);
        return JSON.stringify(plan);
      },
    };
    const r = await runIncident({ scenario: SCENARIOS[0]!, reasoner: repeater, toolConcurrency: 1, ...fast });
    expect(r.report?.stats.cachedToolCalls).toBe(1);
  });

  it("stops when the client aborts", async () => {
    const controller = new AbortController();
    const r = await runIncident({
      scenario: SCENARIOS[0]!,
      reasoner: new SimulationReasoner(),
      signal: controller.signal,
      onEvent: (e) => {
        if (e.type === "tool.result") controller.abort();
      },
      ...fast,
    });
    expect(r.error).toContain("aborted");
  });
});

describe("parseJsonLoose", () => {
  it("accepts fenced JSON and surrounding chatter", () => {
    const fence = "```";
    expect(parseJsonLoose(fence + 'json\n{"a":1}\n' + fence)).toEqual({ ok: true, value: { a: 1 } });
    expect(parseJsonLoose('Sure! {"a":2} hope that helps')).toEqual({ ok: true, value: { a: 2 } });
    expect(parseJsonLoose("nothing here").ok).toBe(false);
  });
});

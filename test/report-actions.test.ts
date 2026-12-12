import { describe, expect, it } from "vitest";
import { runIncident } from "../src/core/orchestrator";
import { ledgerRoot } from "../src/core/receipts";
import { getScenario, serviceCatalog } from "../src/core/scenarios";
import { resolveService, SimulationReasoner } from "../src/core/sim";
import type { Fault, RunEvent } from "../src/core/types";

const run = (id: string, faults: Fault[] = []) =>
  runIncident({ scenario: getScenario(id)!, reasoner: new SimulationReasoner(), faults, toolTimeoutMs: 100, sleep: async () => {} });

describe("proposed actions", () => {
  it("get stable content-derived ids that match the policy events", async () => {
    const a = await run("auth-oom", ["unsafe_action"]);
    const b = await run("auth-oom", ["unsafe_action"]);
    const ids = a.report!.actions.map((x) => x.id);
    expect(ids.every((id) => /^act_[0-9a-f]{10}$/.test(id))).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
    expect(b.report!.actions.map((x) => x.id)).toEqual(ids);
    const fromEvents = a.events.filter((e): e is Extract<RunEvent, { type: "policy.decision" }> => e.type === "policy.decision").map((e) => e.actionId);
    expect(fromEvents).toEqual(ids);
  });

  it("start in the approval state implied by the guardian decision", async () => {
    const r = await run("auth-oom", ["unsafe_action"]);
    for (const a of r.report!.actions) {
      const expected = { auto: "auto", needs_approval: "pending_approval", blocked: "blocked" }[a.policy.decision];
      expect(a.approval.state).toBe(expected);
    }
    expect(r.report!.actions.some((a) => a.approval.state === "blocked")).toBe(true);
    expect(r.report!.actions.some((a) => a.approval.state === "pending_approval")).toBe(true);
  });
});

describe("ledger root and postmortem", () => {
  it("anchors the report to the ordered receipt ids", async () => {
    const r = await run("checkout-5xx");
    expect(r.report!.ledgerRoot).toBe(await ledgerRoot(r.report!.receipts.map((x) => x.id)));
    expect(r.report!.auditHead).toBe(r.report!.ledgerRoot);
    expect(r.report!.ledgerRoot).toMatch(/^[0-9a-f]{64}$/);
  });

  it("lists gated actions as awaiting approval in the markdown", async () => {
    const r = await run("checkout-5xx");
    expect(r.report!.markdown).toContain("## Approvals");
    expect(r.report!.markdown).toMatch(/still awaiting a human decision/);
    expect(r.report!.markdown).toContain(r.report!.actions[0]!.id);
  });
});

describe("service resolution", () => {
  it("prefers catalog names mentioned in the report", () => {
    expect(resolveService("orders is failing, cart looks fine", ["cart", "orders"])).toBe("orders");
    expect(resolveService("orders-api is down", ["orders", "orders-api"])).toBe("orders-api");
    expect(resolveService("orders down, orders retries, cart once", ["cart", "orders"])).toBe("orders");
  });

  it("falls back to the naming convention, then to a single-entry catalog", () => {
    expect(resolveService("billing-api throws 500s", [])).toBe("billing-api");
    expect(resolveService("everything is slow", ["ledger"])).toBe("ledger");
    expect(resolveService("everything is slow", ["a", "b"])).toBeUndefined();
  });

  it("builds the catalog from every data source in a scenario", () => {
    expect(serviceCatalog(getScenario("checkout-5xx")!)).toEqual(["cart-service", "payments-api", "web-frontend"]);
  });
});

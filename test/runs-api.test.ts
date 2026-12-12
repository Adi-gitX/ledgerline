import { describe, expect, it } from "vitest";
import { getScenario } from "../src/core/scenarios";
import { SimulationReasoner } from "../src/core/sim";
import { MemoryRunStore } from "../src/core/store";
import type { Report, RunEvent } from "../src/core/types";
import { createApp } from "../src/server/app";
import { launchRun } from "../src/server/runs";
import { parseSse } from "./helpers";

const CLIENT_A = "client-aaaaaaaaaaaaaaaa";
const CLIENT_B = "client-bbbbbbbbbbbbbbbb";
const json = (body: unknown, headers: Record<string, string> = {}) => ({ method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

function setup() {
  const store = new MemoryRunStore();
  const app = createApp({ defaultPacingMs: 0, store, runsPerMinutePerClient: 1000 });
  const startRun = async (scenario: string, faults: string[] = [], client = CLIENT_A) => {
    const res = await app.request("/api/runs", json({ scenario, faults }, { "x-ledgerline-client": client }));
    return (await res.json()) as { runId: string; report: Report; events: RunEvent[] };
  };
  const decide = (runId: string, actionId: string, body: unknown) => app.request(`/api/runs/${runId}/actions/${actionId}/decision`, json(body));
  return { app, store, startRun, decide };
}

describe("run persistence and listing", () => {
  it("streams a bundled run over POST and persists it under the id from run.started", async () => {
    const { app } = setup();
    const res = await app.request("/api/runs/stream", json({ scenario: "checkout-5xx", pace: 0 }, { "x-ledgerline-client": CLIENT_A }));
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const frames = parseSse(await res.text());
    const first = frames[0]?.data as Extract<RunEvent, { type: "run.started" }>;
    expect(first.type).toBe("run.started");
    expect(first.runId).toMatch(/^run_[A-Za-z0-9_-]{22}$/);
    expect((frames.at(-1)?.data as RunEvent).type).toBe("run.completed");
    const detail = await app.request(`/api/runs/${first.runId}`);
    expect(detail.status).toBe(200);
    const body = (await detail.json()) as { run: { status: string; events: unknown[]; ownerHash?: string } };
    expect(body.run.status).toBe("awaiting_approval");
    expect(body.run.events).toHaveLength(frames.length);
    expect(body.run).not.toHaveProperty("ownerHash");
  });

  it("validates POST stream input", async () => {
    const { app } = setup();
    expect((await app.request("/api/runs/stream", json({ scenario: "nope" }))).status).toBe(400);
    expect((await app.request("/api/runs/stream", { method: "POST", body: "{" })).status).toBe(400);
    expect((await app.request("/api/runs/stream", json({ scenario: "checkout-5xx", pad: "x".repeat(9000) }))).status).toBe(413);
  });

  it("lists only the calling client's runs and nothing without a client header", async () => {
    const { app, startRun } = setup();
    const mine = await startRun("checkout-5xx", [], CLIENT_A);
    await startRun("auth-oom", [], CLIENT_B);
    const anon = (await (await app.request("/api/runs")).json()) as { runs: unknown[]; hint: string };
    expect(anon.runs).toEqual([]);
    expect(anon.hint).toContain("x-ledgerline-client");
    const list = (await (await app.request("/api/runs", { headers: { "x-ledgerline-client": CLIENT_A } })).json()) as { runs: { id: string; status: string; pendingApprovals: number; findings: number }[] };
    expect(list.runs.map((r) => r.id)).toEqual([mine.runId]);
    expect(list.runs[0]).toMatchObject({ status: "awaiting_approval", findings: 1 });
    expect(list.runs[0]!.pendingApprovals).toBeGreaterThan(0);
  });

  it("returns full receipts and a valid integrity block for a stored run", async () => {
    const { app, startRun } = setup();
    const { runId, report } = await startRun("checkout-5xx");
    const body = (await (await app.request(`/api/runs/${runId}`)).json()) as {
      receipts: { id: string; output: string; args: Record<string, unknown> }[];
      integrity: { ledgerRoot: string; auditHead: string; valid: boolean };
    };
    expect(body.receipts.map((r) => r.id)).toEqual(report.receipts.map((r) => r.id));
    expect(body.receipts.every((r) => r.output.length > 0 && Object.keys(r.args).length > 0)).toBe(true);
    expect(body.integrity).toEqual({ ledgerRoot: report.ledgerRoot, auditHead: report.ledgerRoot, valid: true });
  });

  it("404s unknown and malformed run ids", async () => {
    const { app } = setup();
    expect((await app.request("/api/runs/run_doesnotexist000000000")).status).toBe(404);
    expect((await app.request("/api/runs/..%2f..%2fetc")).status).toBe(404);
  });
});

describe("POST /api/runs/:runId/actions/:actionId/decision", () => {
  it("records an approval with an audit entry and regenerates the postmortem", async () => {
    const { decide, startRun } = setup();
    const { runId, report } = await startRun("checkout-5xx");
    const target = report.actions.find((a) => a.approval.state === "pending_approval")!;
    const res = await decide(runId, target.id, { decision: "approved", operator: "  priya  ", note: "rolling back" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { run: { report: Report; audit: { hash: string }[] }; entry: { hash: string; operator: string; prevHash: string }; integrity: { valid: boolean } };
    expect(body.entry.operator).toBe("priya");
    expect(body.entry.prevHash).toBe(report.ledgerRoot);
    expect(body.run.audit).toHaveLength(1);
    expect(body.run.report.actions.find((a) => a.id === target.id)!.approval.state).toBe("approved");
    expect(body.run.report.markdown).toContain("| approved | priya |");
    expect(body.run.report.auditHead).toBe(body.entry.hash);
    expect(body.integrity.valid).toBe(true);
  });

  it("returns 409 Conflict for a blocked destructive action and includes the guardian's reasons", async () => {
    const { decide, startRun } = setup();
    const { runId, report } = await startRun("auth-oom", ["unsafe_action"]);
    const blocked = report.actions.find((a) => a.approval.state === "blocked")!;
    expect(blocked.action.detail).toContain("DROP TABLE");
    const res = await decide(runId, blocked.id, { decision: "approved", operator: "mallory" });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string; action: { state: string; policy: { risk: string; reasons: string[] } } };
    expect(body.error).toContain("can never be approved");
    expect(body.action).toMatchObject({ state: "blocked", policy: { risk: "critical" } });
    expect(body.action.policy.reasons[0]).toContain("destructive");
  });

  it("returns 409 for auto actions and for a second decision on the same action", async () => {
    const { decide, startRun } = setup();
    const { runId, report } = await startRun("checkout-5xx");
    const auto = report.actions.find((a) => a.approval.state === "auto")!;
    expect((await decide(runId, auto.id, { decision: "approved", operator: "x" })).status).toBe(409);
    const pending = report.actions.find((a) => a.approval.state === "pending_approval")!;
    expect((await decide(runId, pending.id, { decision: "rejected", operator: "x" })).status).toBe(200);
    const again = await decide(runId, pending.id, { decision: "approved", operator: "y" });
    expect(again.status).toBe(409);
    expect(((await again.json()) as { error: string }).error).toContain("already rejected by x");
  });

  it("returns 404 for unknown runs and actions and 400 for invalid bodies", async () => {
    const { app, decide, startRun } = setup();
    const { runId, report } = await startRun("checkout-5xx");
    const pending = report.actions.find((a) => a.approval.state === "pending_approval")!;
    expect((await decide("run_missing0000000000000", pending.id, { decision: "approved", operator: "x" })).status).toBe(404);
    expect((await decide(runId, "act_0000000000", { decision: "approved", operator: "x" })).status).toBe(404);
    expect((await decide(runId, pending.id, { decision: "maybe", operator: "x" })).status).toBe(400);
    expect((await decide(runId, pending.id, { decision: "approved", operator: "   " })).status).toBe(400);
    expect((await decide(runId, pending.id, { decision: "approved", operator: "a\u0007b" })).status).toBe(400);
    expect((await decide(runId, pending.id, { decision: "approved", operator: "x", note: "n".repeat(501) })).status).toBe(400);
    expect((await app.request(`/api/runs/${runId}/actions/${pending.id}/decision`, { method: "POST", body: "nope" })).status).toBe(400);
  });

  it("checks the stored chain before each decision and refuses to append to a tampered one", async () => {
    const { decide, startRun, store } = setup();
    const { runId, report } = await startRun("checkout-5xx");
    const pending = report.actions.filter((a) => a.approval.state === "pending_approval");
    expect(pending.length).toBeGreaterThanOrEqual(2);
    expect((await decide(runId, pending[0]!.id, { decision: "approved", operator: "ops" })).status).toBe(200);
    // Rewrite the first entry's note after the fact, as a tampered store would.
    await store.transact(runId, async (current) => ({ next: { ...current!, audit: current!.audit.map((e, i) => (i === 0 ? { ...e, note: "edited later" } : e)) }, value: null }));
    const res = await decide(runId, pending[1]!.id, { decision: "rejected", operator: "ops" });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toContain("audit chain is broken at entry 1");
    const stored = await store.get(runId);
    expect(stored!.audit).toHaveLength(1);
    expect(stored!.report!.actions.find((a) => a.id === pending[1]!.id)!.approval.state).toBe("pending_approval");
  });

  it("moves the stored run to resolved once every gated action is decided", async () => {
    const { app, decide, startRun } = setup();
    const { runId, report } = await startRun("checkout-5xx");
    for (const a of report.actions.filter((x) => x.approval.state === "pending_approval")) {
      expect((await decide(runId, a.id, { decision: "approved", operator: "ops" })).status).toBe(200);
    }
    const body = (await (await app.request(`/api/runs/${runId}`)).json()) as { run: { status: string }; integrity: { valid: boolean } };
    expect(body.run.status).toBe("resolved");
    expect(body.integrity.valid).toBe(true);
  });
});

describe("launchRun lifecycle", () => {
  it("is visible as running while it executes", async () => {
    const store = new MemoryRunStore();
    const seen: string[] = [];
    let id = "";
    await launchRun({
      store,
      scenario: getScenario("search-latency")!,
      source: { kind: "bundled", scenarioId: "search-latency", title: "t" },
      reasoner: new SimulationReasoner(),
      byok: false,
      faults: [],
      ownerHash: null,
      pacingMs: 0,
      onEvent: async (e) => {
        if (e.type === "run.started") {
          id = e.runId;
          seen.push((await store.get(id))!.status);
        }
      },
    });
    expect(seen).toEqual(["running"]);
    expect((await store.get(id))!.status).toBe("awaiting_approval");
  });

  it("persists an aborted run as aborted", async () => {
    const store = new MemoryRunStore();
    const controller = new AbortController();
    const r = await launchRun({
      store,
      scenario: getScenario("checkout-5xx")!,
      source: { kind: "bundled", scenarioId: "checkout-5xx", title: "t" },
      reasoner: new SimulationReasoner(),
      byok: false,
      faults: [],
      ownerHash: null,
      pacingMs: 0,
      signal: controller.signal,
      onEvent: (e) => {
        if (e.type === "tool.result") controller.abort();
      },
    });
    expect(r.error).toContain("aborted");
    expect((await store.get(r.runId))!.status).toBe("aborted");
  });
});

import { describe, expect, it } from "vitest";
import { applyDecision, verifyAuditChain } from "../src/core/audit";
import { KeyedMutex, KvRunStore, type KVNamespaceLike, MemoryRunStore, type RunRecord, StoreError } from "../src/core/store";
import { makeRecord } from "./helpers";

const stamp = (r: RunRecord, id: string, createdAt: string, ownerHash: string | null = "owner-a"): RunRecord => ({ ...r, id, createdAt, ownerHash });

describe("MemoryRunStore", () => {
  it("evicts the least recently used run beyond the count cap", async () => {
    const base = await makeRecord("checkout-5xx");
    const store = new MemoryRunStore({ maxRuns: 3 });
    for (let i = 1; i <= 3; i++) await store.put(stamp(base, `r${i}`, `2026-12-12T00:0${i}:00Z`));
    await store.get("r1");
    await store.put(stamp(base, "r4", "2026-12-12T00:04:00Z"));
    expect(store.size).toBe(3);
    expect(await store.get("r2")).toBeNull();
    expect(await store.get("r1")).not.toBeNull();
  });

  it("evicts by byte budget and refuses a record larger than the whole budget", async () => {
    const base = await makeRecord("checkout-5xx");
    const one = new TextEncoder().encode(JSON.stringify(stamp(base, "a", "x"))).byteLength;
    const store = new MemoryRunStore({ maxBytes: Math.floor(one * 2.5) });
    await store.put(stamp(base, "a", "1"));
    await store.put(stamp(base, "b", "2"));
    await store.put(stamp(base, "c", "3"));
    expect(store.size).toBe(2);
    expect(store.usedBytes).toBeLessThanOrEqual(Math.floor(one * 2.5));
    expect(await store.get("a")).toBeNull();
    await expect(new MemoryRunStore({ maxBytes: 100 }).put(base)).rejects.toBeInstanceOf(StoreError);
  });

  it("expires runs after the TTL", async () => {
    let now = 0;
    const store = new MemoryRunStore({ ttlMs: 1000, now: () => now });
    await store.put(await makeRecord("checkout-5xx", [], { id: "t1" }));
    now = 999;
    expect(await store.get("t1")).not.toBeNull();
    now = 2000;
    expect(await store.get("t1")).toBeNull();
  });

  it("lists only the caller's runs, newest first, and never anonymous runs", async () => {
    const base = await makeRecord("checkout-5xx");
    const store = new MemoryRunStore();
    await store.put(stamp(base, "old", "2026-12-12T00:01:00Z"));
    await store.put(stamp(base, "new", "2026-12-12T00:02:00Z"));
    await store.put(stamp(base, "theirs", "2026-12-12T00:03:00Z", "owner-b"));
    await store.put(stamp(base, "anon", "2026-12-12T00:04:00Z", null));
    expect((await store.list("owner-a", 10)).map((s) => s.id)).toEqual(["new", "old"]);
    expect((await store.list("owner-a", 1)).map((s) => s.id)).toEqual(["new"]);
  });

  it("returns copies, so callers cannot mutate stored state", async () => {
    const store = new MemoryRunStore();
    await store.put(await makeRecord("checkout-5xx", [], { id: "m" }));
    const a = await store.get("m");
    a!.status = "failed";
    expect((await store.get("m"))!.status).not.toBe("failed");
  });
});

describe("KeyedMutex and transact", () => {
  it("serializes concurrent work on one key and runs other keys in parallel", async () => {
    const m = new KeyedMutex();
    const order: string[] = [];
    const slow = (tag: string, ms: number) => m.run("k", async () => {
      order.push(`${tag}+`);
      await new Promise((r) => setTimeout(r, ms));
      order.push(`${tag}-`);
    });
    await Promise.all([slow("a", 20), slow("b", 1), m.run("other", async () => void order.push("o"))]);
    expect(order.indexOf("a-")).toBeLessThan(order.indexOf("b+"));
    expect(order.indexOf("o")).toBeLessThan(order.indexOf("a-"));
    expect(m.size).toBe(0);
  });

  it("lets exactly one of two concurrent approvals of the same action win", async () => {
    const store = new MemoryRunStore();
    const rec = await makeRecord("checkout-5xx", [], { id: "race" });
    await store.put(rec);
    const actionId = rec.report!.actions.find((a) => a.approval.state === "pending_approval")!.id;
    const decide = (operator: string) =>
      store.transact("race", async (cur) => {
        const out = await applyDecision(cur!, { actionId, decision: "approved", operator, note: "" }, new Date().toISOString());
        return out.ok ? { next: out.record, value: 200 } : { value: out.status };
      });
    const results = await Promise.all([decide("ann"), decide("bob")]);
    expect(results.sort()).toEqual([200, 409]);
    expect((await store.get("race"))!.audit).toHaveLength(1);
  });
});

describe("KvRunStore", () => {
  class FakeKv implements KVNamespaceLike {
    readonly data = new Map<string, { value: string; ttl?: number }>();
    async get(key: string) {
      return this.data.get(key)?.value ?? null;
    }
    async put(key: string, value: string, o?: { expirationTtl?: number }) {
      this.data.set(key, { value, ttl: o?.expirationTtl });
    }
  }

  it("round-trips records, keeps an owner index and sets a TTL of at least 60s", async () => {
    const kv = new FakeKv();
    const store = new KvRunStore(kv, { ttlSeconds: 5 });
    const base = await makeRecord("checkout-5xx");
    await store.put(stamp(base, "k1", "2026-12-12T00:01:00Z"));
    await store.put(stamp(base, "k2", "2026-12-12T00:02:00Z"));
    await store.put(stamp(base, "k3", "2026-12-12T00:03:00Z", null));
    expect((await store.get("k1"))?.id).toBe("k1");
    expect(await store.get("missing")).toBeNull();
    expect((await store.list("owner-a", 10)).map((s) => s.id)).toEqual(["k2", "k1"]);
    expect(kv.data.get("run:k1")?.ttl).toBe(60);
    expect(kv.data.has("owner:null")).toBe(false);
  });

  it("updates through transact and refreshes the owner index summary", async () => {
    const kv = new FakeKv();
    const store = new KvRunStore(kv);
    const rec = await makeRecord("checkout-5xx", [], { id: "kt" });
    await store.put(rec);
    const actionId = rec.report!.actions.find((a) => a.approval.state === "pending_approval")!.id;
    const status = await store.transact("kt", async (cur) => {
      const out = await applyDecision(cur!, { actionId, decision: "rejected", operator: "sam", note: "too risky" }, "2026-12-12T10:00:00.000Z");
      return out.ok ? { next: out.record, value: out.record.status } : { value: "error" };
    });
    expect(status).toBe("awaiting_approval");
    const [summary] = await store.list("owner-a", 1);
    expect(summary?.pendingApprovals).toBe(rec.report!.actions.filter((a) => a.approval.state === "pending_approval").length - 1);
  });
});

describe("approval decisions and the audit chain", () => {
  it("records a decision, chains it to the ledger root and regenerates the postmortem", async () => {
    const rec = await makeRecord("checkout-5xx");
    const pending = rec.report!.actions.filter((a) => a.approval.state === "pending_approval");
    const out = await applyDecision(rec, { actionId: pending[0]!.id, decision: "approved", operator: "priya", note: "rollback now" }, "2026-12-12T14:05:00.000Z");
    if (!out.ok) throw new Error(out.error);
    expect(out.entry.prevHash).toBe(rec.report!.ledgerRoot);
    expect(out.entry.seq).toBe(1);
    expect(out.record.report!.auditHead).toBe(out.entry.hash);
    const decided = out.record.report!.actions.find((a) => a.id === pending[0]!.id)!;
    expect(decided.approval).toMatchObject({ state: "approved", operator: "priya", note: "rollback now", auditHash: out.entry.hash });
    expect(out.record.report!.markdown).toContain("| 1 | `" + pending[0]!.id + "` | approved | priya |");
    expect(rec.audit).toHaveLength(0);
    expect(rec.report!.actions.find((a) => a.id === pending[0]!.id)!.approval.state).toBe("pending_approval");
  });

  it("moves the run to resolved once every gated action is decided", async () => {
    let rec = await makeRecord("checkout-5xx");
    expect(rec.status).toBe("awaiting_approval");
    for (const a of rec.report!.actions.filter((x) => x.approval.state === "pending_approval")) {
      const out = await applyDecision(rec, { actionId: a.id, decision: "approved", operator: "ops", note: "" }, new Date().toISOString());
      if (!out.ok) throw new Error(out.error);
      rec = out.record;
    }
    expect(rec.status).toBe("resolved");
    expect(rec.report!.markdown).toMatch(/All \d+ gated action\(s\) have a recorded human decision/);
    expect(await verifyAuditChain(rec.report!.ledgerRoot, rec.audit)).toEqual({ valid: true });
  });

  it("refuses blocked, auto, already decided, unknown and unfinished actions", async () => {
    const rec = await makeRecord("auth-oom", ["unsafe_action"]);
    const by = (state: string) => rec.report!.actions.find((a) => a.approval.state === state)!;
    const decide = (r: RunRecord, actionId: string) => applyDecision(r, { actionId, decision: "approved", operator: "x", note: "" }, "2026-12-12T00:00:00.000Z");
    const blocked = await decide(rec, by("blocked").id);
    expect(blocked).toMatchObject({ ok: false, status: 409 });
    expect(!blocked.ok && blocked.error).toContain("blocked by the guardian");
    expect(await decide(rec, by("auto").id)).toMatchObject({ ok: false, status: 409 });
    expect(await decide(rec, "act_nope")).toMatchObject({ ok: false, status: 404 });
    const first = await decide(rec, by("pending_approval").id);
    if (!first.ok) throw new Error(first.error);
    const again = await decide(first.record, by("pending_approval").id);
    expect(again).toMatchObject({ ok: false, status: 409 });
    expect(!again.ok && again.error).toContain("already approved by x");
    expect(await decide({ ...rec, report: null, status: "running" }, "a")).toMatchObject({ ok: false, status: 409 });
  });

  it("detects every kind of tampering and refuses to append to a broken chain", async () => {
    let rec = await makeRecord("checkout-5xx");
    for (const a of rec.report!.actions.filter((x) => x.approval.state === "pending_approval")) {
      const out = await applyDecision(rec, { actionId: a.id, decision: "rejected", operator: "ops", note: "n" }, new Date().toISOString());
      if (!out.ok) throw new Error(out.error);
      rec = out.record;
    }
    const root = rec.report!.ledgerRoot;
    const audit = rec.audit;
    expect(audit.length).toBeGreaterThanOrEqual(2);
    expect((await verifyAuditChain(root, audit.map((e, i) => (i === 0 ? { ...e, note: "edited" } : e)))).valid).toBe(false);
    expect((await verifyAuditChain(root, audit.map((e, i) => (i === 0 ? { ...e, decision: "approved" as const } : e)))).valid).toBe(false);
    expect((await verifyAuditChain(root, [...audit].reverse())).valid).toBe(false);
    expect((await verifyAuditChain(root, audit.slice(1))).valid).toBe(false);
    expect((await verifyAuditChain("0".repeat(64), audit)).valid).toBe(false);

    const fresh = await makeRecord("auth-oom");
    const target = fresh.report!.actions.find((a) => a.approval.state === "pending_approval")!;
    const forged = { ...fresh, audit: [{ ...audit[0]!, runId: fresh.id }] };
    const refused = await applyDecision(forged, { actionId: target.id, decision: "approved", operator: "x", note: "" }, "2026-12-12T00:00:00.000Z");
    expect(refused).toMatchObject({ ok: false, status: 409 });
    expect(!refused.ok && refused.error).toContain("audit chain is broken");
  });
});

import { describe, expect, it } from "vitest";
import { ReceiptLedger } from "../src/core/receipts";
import { getScenario } from "../src/core/scenarios";
import { toolKey, TOOLS, type ToolContext } from "../src/core/tools";
import type { Hypothesis } from "../src/core/types";
import { verifyHypothesis } from "../src/core/verifier";

const scenario = getScenario("checkout-5xx")!;
const ctx = (): ToolContext => ({ scenario, faults: new Set(), state: {}, attempt: 0, signal: new AbortController().signal });
const run = (tool: keyof typeof TOOLS, args: Record<string, unknown>) => TOOLS[tool].run(TOOLS[tool].args.parse(args), ctx());

describe("tools", () => {
  it("search_logs filters by service and level", async () => {
    const out = await run("search_logs", { service: "payments-api", level: "ERROR", limit: 5 });
    const lines = out.split("\n");
    expect(lines[0]).toMatch(/^search_logs matched \d+ lines \(showing 5\)$/);
    expect(lines.slice(1).every((l) => l.includes(" payments-api ERROR "))).toBe(true);
  });

  it("get_deploys respects the window", async () => {
    expect(await run("get_deploys", { service: "payments-api", windowMinutes: 10 })).toContain("d-482");
    expect(await run("get_deploys", { service: "payments-api", windowMinutes: 10 })).not.toContain("d-481");
  });

  it("get_config_diff rejects unknown deploys", async () => {
    await expect(run("get_config_diff", { deployId: "d-1" })).rejects.toThrow("unknown deploy");
    expect(() => TOOLS.get_config_diff.args.parse({ deployId: "rm -rf" })).toThrow();
  });

  it("query_metric summarizes baseline and peak relative to incident start", async () => {
    const out = await run("query_metric", { name: "http_5xx_rate" });
    expect(out).toContain("summary: http_5xx_rate baseline=0.3 peak=41.2 at 2026-12-10T14:06:00Z");
  });

  it("toolKey is stable regardless of argument order", () => {
    expect(toolKey({ tool: "search_logs", args: { a: 1, b: "x" } })).toBe(toolKey({ tool: "search_logs", args: { b: "x", a: 1 } }));
  });
});

describe("verifyHypothesis", () => {
  async function ledgerWith() {
    const l = new ReceiptLedger();
    const meta = { quarantined: 0, durationMs: 1, attempts: 1, agent: "investigator" as const };
    const deploys = await l.add({ ...meta, tool: "get_deploys", args: {}, output: await run("get_deploys", { service: "payments-api" }) });
    const diff = await l.add({ ...meta, tool: "get_config_diff", args: { deployId: "d-482" }, output: await run("get_config_diff", { deployId: "d-482" }) });
    return { l, deploys, diff };
  }
  const deployLine = 'd-482 payments-api 2026-12-10T13:58:00Z by priya commit 9f1c2ab "tune db connection settings"';

  it("verifies a corroborated claim", async () => {
    const { l, deploys, diff } = await ledgerWith();
    const h: Hypothesis = {
      id: "h1",
      category: "config_change",
      claim: "Deploy d-482 changed DB_POOL_MAX from 50 to 5.",
      suspectDeployId: "d-482",
      evidence: [
        { receiptId: deploys.id, quote: deployLine },
        { receiptId: diff.id, quote: "- DB_POOL_MAX=50" },
        { receiptId: diff.id, quote: "+ DB_POOL_MAX=5" },
      ],
    };
    const v = verifyHypothesis(h, l, { final: false });
    expect(v.status).toBe("verified");
    expect(v.checks.every((c) => c.ok)).toBe(true);
  });

  it("rejects fabricated quotes and invented numbers before the final round", async () => {
    const { l, deploys, diff } = await ledgerWith();
    const h: Hypothesis = {
      id: "h1",
      category: "config_change",
      claim: "Deploy d-482 changed DB_POOL_MAX from 50 to 5 and p99 hit 9800ms.",
      evidence: [
        { receiptId: deploys.id, quote: deployLine },
        { receiptId: diff.id, quote: "- DB_POOL_MAX=50" },
        { receiptId: diff.id, quote: "+ DB_POOL_MAX=5" },
        { receiptId: diff.id, quote: "p99 latency hit 9800ms" },
      ],
    };
    const v = verifyHypothesis(h, l, { final: false });
    expect(v.status).toBe("rejected");
    expect(v.notes.join(" ")).toContain("9800");
    expect(verifyHypothesis(h, l, { final: true }).status).toBe("unsupported");
  });

  it("requires corroboration from two different tools", async () => {
    const { l, diff } = await ledgerWith();
    const h: Hypothesis = {
      id: "h2",
      category: "config_change",
      claim: "DB_POOL_MAX went from 50 to 5.",
      evidence: [
        { receiptId: diff.id, quote: "- DB_POOL_MAX=50" },
        { receiptId: diff.id, quote: "+ DB_POOL_MAX=5" },
      ],
    };
    const v = verifyHypothesis(h, l, { final: false });
    expect(v.status).toBe("unsupported");
    expect(v.notes.join(" ")).toContain("different tools");
  });

  it("flags a suspect deploy that no verified quote names", async () => {
    const { l, deploys, diff } = await ledgerWith();
    const h: Hypothesis = {
      id: "h3",
      category: "bad_deploy",
      claim: "Deploy d-482 is the cause.",
      suspectDeployId: "d-999",
      evidence: [
        { receiptId: deploys.id, quote: deployLine },
        { receiptId: diff.id, quote: "+ DB_POOL_MAX=5" },
      ],
    };
    expect(verifyHypothesis(h, l, { final: false }).status).toBe("rejected");
  });
});

import { describe, expect, it } from "vitest";
import { getScenario } from "../src/core/scenarios";
import { TOOLS } from "../src/core/tools";
import { parseMetricReceipt } from "../web/src/spark";

describe("metric sparkline parser", () => {
  it("reads the series straight from a query_metric receipt", async () => {
    const scenario = getScenario("checkout-5xx")!;
    const metric = scenario.metrics[0]!;
    const output = await TOOLS.query_metric.run({ service: metric.service, name: metric.name }, { scenario, faults: new Set(), state: {}, attempt: 0, signal: new AbortController().signal } as never);
    const m = parseMetricReceipt(output)!;
    expect(m.name).toBe(metric.name);
    expect(m.unit).toBe(metric.unit);
    expect(m.points).toHaveLength(metric.points.length);
    expect(Math.max(...m.points.map((p) => p.v))).toBe(m.peak);
    expect(m.points.some((p) => p.ts === m.peakTs)).toBe(true);
  });

  it("refuses text that is not a metric receipt", () => {
    expect(parseMetricReceipt("deploys for payments-api\nd-1 ...")).toBeNull();
    expect(parseMetricReceipt("metric x (ms) for y, 1-minute points\nsummary: x baseline=1 peak=2 at 2026-12-12T10:00:00Z ratio=2.0\n2026-12-12T10:00:00Z 2")).toBeNull();
  });
});

import { runIncident } from "../src/core/orchestrator";
import { getScenario } from "../src/core/scenarios";
import { SimulationReasoner } from "../src/core/sim";
import { deriveStatus, type RunRecord } from "../src/core/store";
import type { Fault, RunEvent } from "../src/core/types";

export const fast = { toolTimeoutMs: 100, sleep: async () => {} };

export async function makeRecord(scenarioId: string, faults: Fault[] = [], over: Partial<RunRecord> = {}): Promise<RunRecord> {
  const scenario = getScenario(scenarioId)!;
  const r = await runIncident({ scenario, reasoner: new SimulationReasoner(), faults, ...fast });
  const record: RunRecord = {
    id: `run_test_${Math.random().toString(36).slice(2, 10)}`,
    ownerHash: "owner-a",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    source: { kind: "bundled", scenarioId, title: scenario.title },
    mode: "simulation",
    model: "deterministic-heuristics-v1",
    byok: false,
    faults,
    status: "running",
    events: r.events,
    report: r.report,
    error: r.error,
    audit: [],
    ...over,
  };
  record.status = deriveStatus(record);
  return record;
}

export const ofType = <T extends RunEvent["type"]>(events: RunEvent[], type: T) =>
  events.filter((e): e is Extract<RunEvent, { type: T }> => e.type === type);

/** Minimal SSE parser for tests: returns [eventName, parsedData] pairs. */
export function parseSse(text: string): { event: string; data: unknown }[] {
  return text
    .split(/\r?\n\r?\n/)
    .filter((block) => block.trim())
    .map((block) => {
      let event = "message";
      const data: string[] = [];
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
      }
      return { event, data: data.length ? JSON.parse(data.join("\n")) : null };
    });
}

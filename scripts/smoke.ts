import { ingestIncident } from "../src/core/ingest";
import { runIncident } from "../src/core/orchestrator";
import { SAMPLE_INCIDENT } from "../src/core/samples";
import { SCENARIOS } from "../src/core/scenarios";
import { SimulationReasoner } from "../src/core/sim";
import type { Fault, IngestSummary, Scenario } from "../src/core/types";

// Runs every bundled scenario plus the pasted sample incident and prints each postmortem.
// Usage: npm run smoke [-- fault1,fault2]
const faults = (process.argv[2] ?? "").split(",").filter(Boolean) as Fault[];
const sample = await ingestIncident(SAMPLE_INCIDENT);
const runs: { scenario: Scenario; ingest?: IngestSummary }[] = [...SCENARIOS.map((scenario) => ({ scenario })), { scenario: sample.scenario, ingest: sample.summary }];

let failed = 0;
for (const { scenario, ingest } of runs) {
  const r = await runIncident({ scenario, reasoner: new SimulationReasoner(), faults, toolTimeoutMs: 300, ...(ingest ? { ingest } : {}) });
  console.log("=".repeat(80));
  if (!r.report) {
    failed++;
    console.log(scenario.id, "FAILED", r.error);
    continue;
  }
  console.log(r.report.markdown);
}
if (failed) process.exitCode = 1;

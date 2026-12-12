import { runIncident } from "../src/core/orchestrator";
import { SCENARIOS } from "../src/core/scenarios";
import { SimulationReasoner } from "../src/core/sim";
import type { Fault } from "../src/core/types";

const faults = (process.argv[2] ?? "").split(",").filter(Boolean) as Fault[];
for (const scenario of SCENARIOS) {
  const r = await runIncident({ scenario, reasoner: new SimulationReasoner(), faults, toolTimeoutMs: 300 });
  console.log("=".repeat(80));
  if (!r.report) { console.log(scenario.id, "FAILED", r.error); continue; }
  console.log(r.report.markdown);
}

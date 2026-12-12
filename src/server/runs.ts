import { randomToken } from "../core/hash";
import { runIncident, type RunResult } from "../core/orchestrator";
import type { Scenario } from "../core/scenarios";
import { deriveStatus, KvRunStore, type KVNamespaceLike, MemoryRunStore, type RunRecord, type RunSource, type RunStore } from "../core/store";
import type { Fault, IngestSummary, Reasoner, RunEvent } from "../core/types";

export const RUN_ID_RE = /^run_[A-Za-z0-9_-]{8,64}$/;

export const newRunId = (): string => `run_${randomToken(16)}`;

/**
 * Picks the store for a request. A KV namespace bound as RUNS wins; otherwise one bounded
 * in-memory store per app instance (per process on Node, per isolate on Workers).
 */
export class StoreResolver {
  private readonly memory: RunStore;
  private readonly kvStores = new WeakMap<object, KvRunStore>();

  constructor(private readonly fixed?: RunStore) {
    this.memory = new MemoryRunStore();
  }

  for(env: Record<string, unknown> | undefined): RunStore {
    if (this.fixed) return this.fixed;
    const kv = env?.RUNS as KVNamespaceLike | undefined;
    if (kv && typeof kv.get === "function" && typeof kv.put === "function") {
      let store = this.kvStores.get(kv);
      if (!store) this.kvStores.set(kv, (store = new KvRunStore(kv)));
      return store;
    }
    return this.memory;
  }
}

export interface LaunchInput {
  store: RunStore;
  scenario: Scenario;
  source: RunSource;
  reasoner: Reasoner;
  byok: boolean;
  faults: Fault[];
  ownerHash: string | null;
  pacingMs: number;
  ingest?: IngestSummary;
  signal?: AbortSignal;
  /** Applied to every event before it leaves the process or reaches the store. */
  sanitize?: (e: RunEvent) => RunEvent;
  onEvent?: (e: RunEvent) => void | Promise<void>;
}

export interface LaunchResult extends RunResult {
  persisted: boolean;
}

/**
 * The single path every run takes, whatever the transport (sync JSON, SSE, MCP).
 * It persists a running record first, so the run is visible while it executes,
 * then the final record with events, report, error and derived status.
 */
export async function launchRun(i: LaunchInput): Promise<LaunchResult> {
  const runId = newRunId();
  const now = new Date().toISOString();
  const base: RunRecord = {
    id: runId,
    ownerHash: i.ownerHash,
    createdAt: now,
    updatedAt: now,
    source: i.ingest ? { ...i.source, ingest: i.ingest } : i.source,
    mode: i.reasoner.mode,
    model: i.reasoner.model,
    byok: i.byok,
    faults: i.faults,
    status: "running",
    events: [],
    report: null,
    error: null,
    audit: [],
  };
  let persisted = await tryPut(i.store, base);

  const sanitize = i.sanitize ?? ((e: RunEvent) => e);
  const result = await runIncident({
    scenario: i.scenario,
    reasoner: i.reasoner,
    faults: i.faults,
    runId,
    pacingMs: i.pacingMs,
    ...(i.ingest ? { ingest: i.ingest } : {}),
    ...(i.signal ? { signal: i.signal } : {}),
    onEvent: async (e) => {
      await i.onEvent?.(sanitize(e));
    },
  });

  const events = result.events.map(sanitize);
  const last = events.at(-1);
  const report = last?.type === "run.completed" ? last.report : null;
  const error = last?.type === "run.failed" ? last.error : null;
  const final: RunRecord = {
    ...base,
    updatedAt: new Date().toISOString(),
    events,
    report,
    error,
    status: i.signal?.aborted ? "aborted" : error ? "failed" : "running",
  };
  final.status = deriveStatus(final);
  persisted = (await tryPut(i.store, final)) && persisted;
  return { runId, events, report, error, persisted };
}

async function tryPut(store: RunStore, record: RunRecord): Promise<boolean> {
  try {
    await store.put(record);
    return true;
  } catch (e) {
    console.error(`run store rejected ${record.id}: ${e instanceof Error ? e.name : "error"}`);
    return false;
  }
}

/** Receipts with full output, rebuilt from the event log (each receipt appears once). */
export function receiptsOf(events: readonly RunEvent[]) {
  const seen = new Map<string, { id: string; tool: string; args: Record<string, string | number>; output: string; quarantined: number; agent: string }>();
  const argsByCall = new Map<string, Record<string, string | number>>();
  for (const e of events) {
    if (e.type === "tool.call") argsByCall.set(e.callId, e.args);
    if (e.type === "tool.result" && !seen.has(e.receiptId)) {
      seen.set(e.receiptId, { id: e.receiptId, tool: e.tool, args: argsByCall.get(e.callId) ?? {}, output: e.output, quarantined: e.quarantined, agent: e.agent });
    }
  }
  return [...seen.values()];
}

/** What the API returns for a stored run. The owner hash stays server side. */
export function publicRecord(r: RunRecord): Omit<RunRecord, "ownerHash"> {
  const { ownerHash: _owner, ...rest } = r;
  return rest;
}

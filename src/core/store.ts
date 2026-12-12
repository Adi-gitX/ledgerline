import { sha256Hex } from "./hash";
import type { AuditEntry, Fault, IngestSummary, Mode, Report, RunEvent } from "./types";

export type RunStatus = "running" | "awaiting_approval" | "resolved" | "inconclusive" | "failed" | "aborted";

export interface RunSource {
  kind: "bundled" | "custom";
  scenarioId: string;
  title: string;
  /** Present for pasted incidents: what ingestion parsed, inferred and assigned. */
  ingest?: IngestSummary;
}

export interface RunRecord {
  id: string;
  /** sha256 of the creating client's token; null for callers that sent none. Never the token itself. */
  ownerHash: string | null;
  createdAt: string;
  updatedAt: string;
  source: RunSource;
  mode: Mode;
  model: string;
  /** True when the caller supplied their own LLM key for this run. The key itself is never stored. */
  byok: boolean;
  faults: Fault[];
  status: RunStatus;
  events: RunEvent[];
  report: Report | null;
  error: string | null;
  audit: AuditEntry[];
}

export interface RunSummary {
  id: string;
  title: string;
  sourceKind: RunSource["kind"];
  scenarioId: string;
  mode: Mode;
  model: string;
  byok: boolean;
  status: RunStatus;
  createdAt: string;
  updatedAt: string;
  findings: number;
  pendingApprovals: number;
  rootCause: string | null;
}

export class StoreError extends Error {
  override name = "StoreError";
}

export interface RunStore {
  readonly kind: "memory" | "kv";
  put(record: RunRecord): Promise<void>;
  get(runId: string): Promise<RunRecord | null>;
  list(ownerHash: string, limit: number): Promise<RunSummary[]>;
  /**
   * Read-modify-write on one run, serialized per run id within this process or isolate,
   * so two concurrent decisions on the same action cannot both pass the state check.
   */
  transact<T>(runId: string, fn: (current: RunRecord | null) => Promise<{ next?: RunRecord; value: T }>): Promise<T>;
}

export function deriveStatus(r: Pick<RunRecord, "report" | "error" | "status">): RunStatus {
  if (r.status === "aborted" || r.status === "failed") return r.status;
  if (r.error) return "failed";
  if (!r.report) return "running";
  if (r.report.actions.some((a) => a.approval.state === "pending_approval")) return "awaiting_approval";
  return r.report.status === "root_cause_identified" ? "resolved" : "inconclusive";
}

export function summarize(r: RunRecord): RunSummary {
  const findings = r.report ? (r.report.rootCause ? 1 : 0) + r.report.otherFindings.length : 0;
  return {
    id: r.id,
    title: r.source.title,
    sourceKind: r.source.kind,
    scenarioId: r.source.scenarioId,
    mode: r.mode,
    model: r.model,
    byok: r.byok,
    status: r.status,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    findings,
    pendingApprovals: r.report?.actions.filter((a) => a.approval.state === "pending_approval").length ?? 0,
    rootCause: r.report?.rootCause?.claim ?? null,
  };
}

export function ownerHashOf(token: string): Promise<string> {
  return sha256Hex(`ledgerline/owner/v1\n${token}`);
}

/** Per-key promise chain. Callers with the same key run strictly one after another. */
export class KeyedMutex {
  private readonly tails = new Map<string, Promise<void>>();

  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((resolve) => (release = resolve));
    const tail = prev.then(() => mine);
    this.tails.set(key, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }

  get size(): number {
    return this.tails.size;
  }
}

const encoder = new TextEncoder();
const byteLength = (s: string): number => encoder.encode(s).byteLength;

export interface MemoryStoreOptions {
  maxRuns?: number;
  maxBytes?: number;
  ttlMs?: number;
  now?: () => number;
}

interface Slot {
  json: string;
  bytes: number;
  expires: number;
  summary: RunSummary;
  ownerHash: string | null;
}

/**
 * Bounded in-process store. Records are kept serialized, which makes the byte budget exact
 * and means callers can never mutate stored state through a shared reference (same semantics
 * as KV). Map insertion order doubles as LRU order: reads and writes move a run to the end.
 */
export class MemoryRunStore implements RunStore {
  readonly kind = "memory" as const;
  private readonly slots = new Map<string, Slot>();
  private bytes = 0;
  private readonly mutex = new KeyedMutex();
  private readonly maxRuns: number;
  private readonly maxBytes: number;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(o: MemoryStoreOptions = {}) {
    this.maxRuns = o.maxRuns ?? 200;
    this.maxBytes = o.maxBytes ?? 32 * 1024 * 1024;
    this.ttlMs = o.ttlMs ?? 24 * 60 * 60 * 1000;
    this.now = o.now ?? (() => Date.now());
  }

  get size(): number {
    return this.slots.size;
  }

  get usedBytes(): number {
    return this.bytes;
  }

  private drop(id: string): void {
    const slot = this.slots.get(id);
    if (!slot) return;
    this.bytes -= slot.bytes;
    this.slots.delete(id);
  }

  private sweepExpired(): void {
    const t = this.now();
    for (const [id, slot] of this.slots) if (slot.expires <= t) this.drop(id);
  }

  async put(record: RunRecord): Promise<void> {
    const json = JSON.stringify(record);
    const bytes = byteLength(json);
    if (bytes > this.maxBytes) throw new StoreError(`run ${record.id} is ${bytes} bytes, larger than the whole store budget`);
    this.sweepExpired();
    this.drop(record.id);
    this.slots.set(record.id, { json, bytes, expires: this.now() + this.ttlMs, summary: summarize(record), ownerHash: record.ownerHash });
    this.bytes += bytes;
    for (const id of this.slots.keys()) {
      if (this.slots.size <= this.maxRuns && this.bytes <= this.maxBytes) break;
      if (id !== record.id) this.drop(id);
    }
  }

  async get(runId: string): Promise<RunRecord | null> {
    const slot = this.slots.get(runId);
    if (!slot) return null;
    if (slot.expires <= this.now()) {
      this.drop(runId);
      return null;
    }
    this.slots.delete(runId);
    this.slots.set(runId, slot);
    return JSON.parse(slot.json) as RunRecord;
  }

  async list(ownerHash: string, limit: number): Promise<RunSummary[]> {
    this.sweepExpired();
    const mine = [...this.slots.values()].filter((s) => s.ownerHash === ownerHash).map((s) => s.summary);
    return mine.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, limit);
  }

  transact<T>(runId: string, fn: (current: RunRecord | null) => Promise<{ next?: RunRecord; value: T }>): Promise<T> {
    return this.mutex.run(runId, async () => {
      const { next, value } = await fn(await this.get(runId));
      if (next) await this.put(next);
      return value;
    });
  }
}

/** The subset of the Workers KV binding this store needs. Kept structural so tests can use a fake. */
export interface KVNamespaceLike {
  get(key: string, type: "text"): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
}

const OWNER_INDEX_MAX = 50;

/**
 * Workers KV adapter. Bind a namespace as RUNS to enable it. Records and a per-owner index
 * expire with KV's native TTL. KV has no compare-and-swap and is eventually consistent across
 * locations, so writes are serialized per isolate only; see the README limits section.
 */
export class KvRunStore implements RunStore {
  readonly kind = "kv" as const;
  private readonly mutex = new KeyedMutex();
  private readonly ttlSeconds: number;

  constructor(
    private readonly kv: KVNamespaceLike,
    o: { ttlSeconds?: number } = {},
  ) {
    this.ttlSeconds = Math.max(60, o.ttlSeconds ?? 24 * 60 * 60);
  }

  async put(record: RunRecord): Promise<void> {
    await this.kv.put(`run:${record.id}`, JSON.stringify(record), { expirationTtl: this.ttlSeconds });
    if (!record.ownerHash) return;
    const key = `owner:${record.ownerHash}`;
    await this.mutex.run(key, async () => {
      const index = JSON.parse((await this.kv.get(key, "text")) ?? "[]") as RunSummary[];
      const next = [summarize(record), ...index.filter((s) => s.id !== record.id)]
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, OWNER_INDEX_MAX);
      await this.kv.put(key, JSON.stringify(next), { expirationTtl: this.ttlSeconds });
    });
  }

  async get(runId: string): Promise<RunRecord | null> {
    const json = await this.kv.get(`run:${runId}`, "text");
    return json ? (JSON.parse(json) as RunRecord) : null;
  }

  async list(ownerHash: string, limit: number): Promise<RunSummary[]> {
    const json = await this.kv.get(`owner:${ownerHash}`, "text");
    return json ? (JSON.parse(json) as RunSummary[]).slice(0, limit) : [];
  }

  transact<T>(runId: string, fn: (current: RunRecord | null) => Promise<{ next?: RunRecord; value: T }>): Promise<T> {
    return this.mutex.run(`run:${runId}`, async () => {
      const { next, value } = await fn(await this.get(runId));
      if (next) await this.put(next);
      return value;
    });
  }
}

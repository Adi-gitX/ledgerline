import type { AuditEntry, Fault, IngestSummary, RunEvent } from "../../src/core/types";
import type { RunRecord, RunSummary } from "../../src/core/store";
import { byokHeaders } from "./byok";
import { createSseParser } from "./sse";

export interface ScenarioInfo {
  id: string;
  title: string;
  report: string;
  startedAt: string;
}

export interface AppConfig {
  mode: "llm" | "simulation";
  model: string;
  faults: Fault[];
  version: string;
  store: "memory" | "kv";
  limits: { bodyBytes: number; logsBytes: number; metricsBytes: number; deployNotesBytes: number; runbookBytes: number; reportMax: number; titleMax: number };
  byok: { allowedHosts: string[]; anyPublicHost: boolean };
  /** Present only when the deployment sets a Cloudflare Web Analytics site token. */
  analytics: { provider: "cloudflare"; token: string } | null;
}

export type PublicRun = Omit<RunRecord, "ownerHash">;
export interface Integrity {
  ledgerRoot: string;
  auditHead: string;
  valid: boolean;
  brokenAt?: number;
  reason?: string;
}
export interface RunDetail {
  run: PublicRun;
  integrity: Integrity | null;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly issues: { path: string; message: string }[] = [],
  ) {
    super(message);
  }
}

/** A random per-browser token so the server can list "your" runs. Only its hash is stored server side. */
function clientToken(): string {
  const KEY = "ledgerline.client";
  let token = localStorage.getItem(KEY);
  if (!token || !/^[A-Za-z0-9_-]{16,128}$/.test(token)) {
    const bytes = crypto.getRandomValues(new Uint8Array(18));
    token = btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    localStorage.setItem(KEY, token);
  }
  return token;
}

const baseHeaders = (): Record<string, string> => ({ "x-ledgerline-client": clientToken() });

async function fail(res: Response): Promise<never> {
  let message = `request failed with ${res.status}`;
  let issues: { path: string; message: string }[] = [];
  try {
    const body = (await res.json()) as { error?: string; issues?: { path: string; message: string }[] };
    if (body.error) message = body.error;
    if (body.issues) issues = body.issues;
  } catch {
    /* non-JSON error body */
  }
  throw new ApiError(res.status, message, issues);
}

async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(path, { headers: baseHeaders() });
  if (!res.ok) await fail(res);
  return (await res.json()) as T;
}

async function postJson<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(path, { method: "POST", headers: { ...baseHeaders(), "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!res.ok) await fail(res);
  return (await res.json()) as T;
}

/** The most runs the list endpoint returns in one call (the server caps it at 100). */
export const RUNS_LIMIT = 100;

export const api = {
  config: () => getJson<AppConfig>("/api/config"),
  scenarios: () => getJson<ScenarioInfo[]>("/api/scenarios"),
  runs: () => getJson<{ runs: RunSummary[]; store: string }>(`/api/runs?limit=${RUNS_LIMIT}`),
  run: (id: string) => getJson<RunDetail>(`/api/runs/${encodeURIComponent(id)}`),
  decide: (runId: string, actionId: string, body: { decision: "approved" | "rejected"; operator: string; note: string }) =>
    postJson<{ run: PublicRun; entry: AuditEntry; integrity: Integrity }>(`/api/runs/${encodeURIComponent(runId)}/actions/${encodeURIComponent(actionId)}/decision`, body),
};

/**
 * POSTs a run request and streams its events. BYOK headers are attached here and nowhere
 * else, straight from memory; they are never written to storage.
 */
export async function streamRun(path: string, body: unknown, onEvent: (e: RunEvent) => void, signal: AbortSignal): Promise<void> {
  const res = await fetch(path, {
    method: "POST",
    headers: { ...baseHeaders(), ...byokHeaders(), "content-type": "application/json", accept: "text/event-stream" },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok || !res.body) return fail(res);
  const stream = res.body;
  const parser = createSseParser((m) => {
    if (m.event === "run") onEvent(JSON.parse(m.data) as RunEvent);
  });
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    parser.push(decoder.decode(value, { stream: true }));
  }
  parser.push(decoder.decode());
  parser.end();
}

export type { IngestSummary };

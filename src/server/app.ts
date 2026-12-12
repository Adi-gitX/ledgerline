import { type Context, Hono } from "hono";
import { env } from "hono/adapter";
import { bodyLimit } from "hono/body-limit";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import { applyDecision, type DecisionOutcome, verifyAuditChain } from "../core/audit";
import { type CustomIncident, CustomIncidentSchema, IngestError, ingestIncident } from "../core/ingest";
import { INCIDENT_LIMITS } from "../core/limits";
import { type EnvLike, OpenAICompatibleReasoner } from "../core/llm";
import { getScenario, type Scenario, SCENARIOS } from "../core/scenarios";
import { SimulationReasoner } from "../core/sim";
import { ownerHashOf, type RunSource, type RunStore } from "../core/store";
import { type Fault, FAULTS, type IngestSummary, type Reasoner, type RunEvent } from "../core/types";
import { allowedHosts, makeRedactor, readByok, redactDeep } from "./byok";
import { analyticsFromEnv } from "./analytics";
import { registerDiscovery } from "./discovery";
import { registerMcp, type TriageOutcome } from "./mcp";
import { launchRun, publicRecord, receiptsOf, RUN_ID_RE, StoreResolver } from "./runs";

export const VERSION = "0.2.0";

export function reasonerFromEnv(e: EnvLike): Reasoner {
  if (e.LLM_API_KEY) {
    return new OpenAICompatibleReasoner({
      apiKey: e.LLM_API_KEY,
      baseUrl: e.LLM_BASE_URL || "https://api.openai.com/v1",
      model: e.LLM_MODEL || "gpt-4o-mini",
    });
  }
  return new SimulationReasoner();
}

export interface AppOptions {
  reasonerFactory?: (e: EnvLike) => Reasoner;
  defaultPacingMs?: number;
  maxConcurrentRuns?: number;
  runsPerMinutePerClient?: number;
  /** Fixed store, mainly for tests. Without it: KV when RUNS is bound, else in-memory. */
  store?: RunStore;
  /** fetch used for BYOK provider calls. Tests inject a mock; production uses the global. */
  byokFetch?: typeof fetch;
}

export interface ResolvedReasoner {
  reasoner: Reasoner;
  byok: boolean;
  /** Redacts every LLM key this run could have touched. Undefined for simulation runs. */
  sanitize?: (e: RunEvent) => RunEvent;
}

/** Best effort, per isolate. Put Cloudflare rate limiting rules in front for real traffic. */
export class FixedWindowLimiter {
  private readonly hits = new Map<string, { start: number; count: number }>();
  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly now: () => number = () => Date.now(),
  ) {}

  allow(key: string): boolean {
    const t = this.now();
    if (this.hits.size > 5000) for (const [k, v] of this.hits) if (t - v.start >= this.windowMs) this.hits.delete(k);
    const entry = this.hits.get(key);
    if (!entry || t - entry.start >= this.windowMs) {
      this.hits.set(key, { start: t, count: 1 });
      return true;
    }
    entry.count++;
    return entry.count <= this.limit;
  }
}

type RunRequest = { ok: true; scenario: Scenario; faults: Fault[] } | { ok: false; error: string };

export function parseFaults(faults: unknown): { ok: true; faults: Fault[] } | { ok: false; error: string } {
  const raw = Array.isArray(faults) ? faults : typeof faults === "string" && faults ? faults.split(",") : [];
  const list: Fault[] = [];
  for (const f of raw) {
    if (typeof f !== "string" || !(FAULTS as readonly string[]).includes(f)) return { ok: false, error: `unknown fault "${String(f).slice(0, 40)}"` };
    if (!list.includes(f as Fault)) list.push(f as Fault);
  }
  return { ok: true, faults: list };
}

export function parseRunRequest(scenarioId: unknown, faults: unknown): RunRequest {
  if (typeof scenarioId !== "string" || !scenarioId) return { ok: false, error: "scenario is required" };
  const scenario = getScenario(scenarioId);
  if (!scenario) return { ok: false, error: `unknown scenario "${scenarioId.slice(0, 40)}"` };
  const parsed = parseFaults(faults);
  return parsed.ok ? { ok: true, scenario, faults: parsed.faults } : parsed;
}

const clientKey = (c: Context): string =>
  c.req.header("cf-connecting-ip") ?? c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ?? "local";

const CLIENT_TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;

/** The browser keeps a random token and sends it so it can list its own runs. Only its hash is stored. */
async function ownerOf(c: Context): Promise<string | null> {
  const token = c.req.header("x-ledgerline-client");
  return token && CLIENT_TOKEN_RE.test(token) ? ownerHashOf(token) : null;
}

export const DecisionSchema = z.object({
  decision: z.enum(["approved", "rejected"]),
  operator: z
    .string()
    .trim()
    .min(1, "operator is required")
    .max(80)
    .regex(/^[^\p{Cc}]*$/u, "operator must not contain control characters"),
  note: z.string().trim().max(500).default(""),
});

export const formatZodIssues = (e: z.ZodError) => e.issues.slice(0, 10).map((i) => ({ path: i.path.join(".") || "(root)", message: i.message }));

async function readJson(c: Context): Promise<{ ok: true; body: unknown } | { ok: false }> {
  try {
    return { ok: true, body: await c.req.json() };
  } catch {
    return { ok: false };
  }
}

export function createApp(opts: AppOptions = {}) {
  const app = new Hono();
  const factory = opts.reasonerFactory ?? reasonerFromEnv;
  const limiter = new FixedWindowLimiter(opts.runsPerMinutePerClient ?? 20, 60_000);
  const decisionLimiter = new FixedWindowLimiter(60, 60_000);
  const stores = new StoreResolver(opts.store);
  const maxActive = opts.maxConcurrentRuns ?? 10;
  const pacing = opts.defaultPacingMs ?? 350;
  let active = 0;

  const storeOf = (c: Context): RunStore => stores.for(c.env as Record<string, unknown> | undefined);

  /** Per request: the caller's own key wins over the server's; both are redacted from everything we emit. */
  const resolveReasoner = (c: Context): { ok: true; r: ResolvedReasoner } | { ok: false; error: string } => {
    const e = env<EnvLike>(c);
    const byok = readByok((name) => c.req.header(name), e);
    if (byok.kind === "error") return { ok: false, error: byok.error };
    const reasoner =
      byok.kind === "ok"
        ? new OpenAICompatibleReasoner({ ...byok.config, ...(opts.byokFetch ? { fetchImpl: opts.byokFetch } : {}) })
        : factory(e);
    if (reasoner.mode !== "llm") return { ok: true, r: { reasoner, byok: false } };
    const redact = makeRedactor([byok.kind === "ok" ? byok.config.apiKey : "", e.LLM_API_KEY ?? ""]);
    return { ok: true, r: { reasoner, byok: byok.kind === "ok", sanitize: (ev) => redactDeep(ev, redact) } };
  };

  const admit = (c: Context): string | null => {
    if (!limiter.allow(clientKey(c))) return "too many runs from this client, try again in a minute";
    if (active >= maxActive) return "server is busy, try again shortly";
    return null;
  };

  interface Prepared {
    scenario: Scenario;
    source: RunSource;
    faults: Fault[];
    pacingMs: number;
    ingest?: IngestSummary;
  }

  const prepareBundled = (scenario: Scenario, faults: Fault[], pacingMs: number): Prepared => ({
    scenario,
    source: { kind: "bundled", scenarioId: scenario.id, title: scenario.title },
    faults,
    pacingMs,
  });

  /** Shared by the GET and POST streaming endpoints. Admission is checked by the caller. */
  const streamRun = async (c: Context, p: Prepared, r: ResolvedReasoner) => {
    const store = storeOf(c);
    const ownerHash = await ownerOf(c);
    active++;
    return streamSSE(c, async (stream) => {
      const controller = new AbortController();
      stream.onAbort(() => controller.abort());
      try {
        await launchRun({
          store,
          scenario: p.scenario,
          source: p.source,
          reasoner: r.reasoner,
          byok: r.byok,
          ...(r.sanitize ? { sanitize: r.sanitize } : {}),
          faults: p.faults,
          ownerHash,
          pacingMs: p.pacingMs,
          ...(p.ingest ? { ingest: p.ingest } : {}),
          signal: controller.signal,
          onEvent: (e: RunEvent) => stream.writeSSE({ event: "run", id: String(e.seq), data: JSON.stringify(e) }),
        });
      } finally {
        active--;
      }
    });
  };

  const runSync = async (c: Context, p: Prepared, r: ResolvedReasoner) => {
    active++;
    try {
      const result = await launchRun({
        store: storeOf(c),
        scenario: p.scenario,
        source: p.source,
        reasoner: r.reasoner,
        byok: r.byok,
        ...(r.sanitize ? { sanitize: r.sanitize } : {}),
        faults: p.faults,
        ownerHash: await ownerOf(c),
        pacingMs: 0,
        ...(p.ingest ? { ingest: p.ingest } : {}),
      });
      const { persisted: _persisted, ...body } = result;
      return c.json(p.ingest ? { ...body, ingest: p.ingest } : body, result.error ? 500 : 200);
    } finally {
      active--;
    }
  };

  const securityHeaders = async (c: Context, next: () => Promise<void>) => {
    await next();
    c.header("x-content-type-options", "nosniff");
    c.header("cache-control", "no-store");
  };
  app.use("/api/*", securityHeaders);
  app.use("/mcp", securityHeaders);

  registerDiscovery(app, VERSION);

  app.get("/api/health", (c) => c.json({ ok: true, service: "ledgerline", version: VERSION }));

  app.get("/api/config", (c) => {
    const r = factory(env<EnvLike>(c));
    const hosts = allowedHosts(env<EnvLike>(c));
    return c.json({
      mode: r.mode,
      model: r.model,
      faults: FAULTS,
      version: VERSION,
      store: storeOf(c).kind,
      limits: INCIDENT_LIMITS,
      byok: { allowedHosts: hosts.hosts, anyPublicHost: hosts.any },
      analytics: analyticsFromEnv(env<EnvLike>(c)),
    });
  });

  app.get("/api/scenarios", (c) =>
    c.json(SCENARIOS.map((s) => ({ id: s.id, title: s.title, report: s.report, startedAt: s.startedAt }))),
  );

  app.get("/api/runs/stream", async (c) => {
    const req = parseRunRequest(c.req.query("scenario"), c.req.query("faults"));
    if (!req.ok) return c.json({ error: req.error }, 400);
    const rr = resolveReasoner(c);
    if (!rr.ok) return c.json({ error: rr.error }, 400);
    const denied = admit(c);
    if (denied) return c.json({ error: denied }, 429);
    return streamRun(c, prepareBundled(req.scenario, req.faults, c.req.query("pace") === "0" ? 0 : pacing), rr.r);
  });

  app.post("/api/runs/stream", bodyLimit({ maxSize: 8 * 1024, onError: (c) => c.json({ error: "body too large" }, 413) }), async (c) => {
    const parsed = await readJson(c);
    if (!parsed.ok) return c.json({ error: "body must be JSON" }, 400);
    const body = (parsed.body ?? {}) as { scenario?: unknown; faults?: unknown; pace?: unknown };
    const req = parseRunRequest(body.scenario, body.faults);
    if (!req.ok) return c.json({ error: req.error }, 400);
    const rr = resolveReasoner(c);
    if (!rr.ok) return c.json({ error: rr.error }, 400);
    const denied = admit(c);
    if (denied) return c.json({ error: denied }, 429);
    return streamRun(c, prepareBundled(req.scenario, req.faults, body.pace === 0 ? 0 : pacing), rr.r);
  });

  app.post("/api/runs", bodyLimit({ maxSize: 8 * 1024, onError: (c) => c.json({ error: "body too large" }, 413) }), async (c) => {
    const parsed = await readJson(c);
    if (!parsed.ok) return c.json({ error: "body must be JSON" }, 400);
    const body = (parsed.body ?? {}) as { scenario?: unknown; faults?: unknown };
    const req = parseRunRequest(body.scenario, body.faults);
    if (!req.ok) return c.json({ error: req.error }, 400);
    const rr = resolveReasoner(c);
    if (!rr.ok) return c.json({ error: rr.error }, 400);
    const denied = admit(c);
    if (denied) return c.json({ error: denied }, 429);
    return runSync(c, prepareBundled(req.scenario, req.faults, 0), rr.r);
  });

  const ingestPrepared = async (input: CustomIncident, pacingMs: number): Promise<Prepared> => {
    const { scenario, summary } = await ingestIncident(input);
    return { scenario, source: { kind: "custom", scenarioId: scenario.id, title: scenario.title }, faults: input.faults ?? [], pacingMs, ingest: summary };
  };

  /** Validates and ingests a pasted incident. Returns a ready-to-run Prepared or an HTTP error response. */
  const prepareCustom = async (c: Context): Promise<{ ok: true; p: Prepared } | { ok: false; res: Response }> => {
    const parsed = await readJson(c);
    if (!parsed.ok) return { ok: false, res: c.json({ error: "body must be JSON" }, 400) };
    const body = (parsed.body ?? {}) as Record<string, unknown>;
    const pace = body.pace;
    delete body.pace;
    const input = CustomIncidentSchema.safeParse(body);
    if (!input.success) return { ok: false, res: c.json({ error: "invalid incident", issues: formatZodIssues(input.error) }, 400) };
    try {
      return { ok: true, p: await ingestPrepared(input.data, pace === 0 ? 0 : pacing) };
    } catch (e) {
      if (e instanceof IngestError) return { ok: false, res: c.json({ error: e.message }, 422) };
      throw e;
    }
  };

  const customLimit = bodyLimit({ maxSize: INCIDENT_LIMITS.bodyBytes, onError: (c) => c.json({ error: `incident body must be at most ${INCIDENT_LIMITS.bodyBytes / 1024} KB` }, 413) });

  app.post("/api/runs/custom", customLimit, async (c) => {
    const prep = await prepareCustom(c);
    if (!prep.ok) return prep.res;
    const rr = resolveReasoner(c);
    if (!rr.ok) return c.json({ error: rr.error }, 400);
    const denied = admit(c);
    if (denied) return c.json({ error: denied }, 429);
    return runSync(c, prep.p, rr.r);
  });

  app.post("/api/runs/custom/stream", customLimit, async (c) => {
    const prep = await prepareCustom(c);
    if (!prep.ok) return prep.res;
    const rr = resolveReasoner(c);
    if (!rr.ok) return c.json({ error: rr.error }, 400);
    const denied = admit(c);
    if (denied) return c.json({ error: denied }, 429);
    return streamRun(c, prep.p, rr.r);
  });

  app.get("/api/runs", async (c) => {
    const owner = await ownerOf(c);
    if (!owner) return c.json({ runs: [], hint: "send an x-ledgerline-client header (16 to 128 url-safe characters) to list the runs you created" });
    const limit = Math.min(100, Math.max(1, Number(c.req.query("limit")) || 30));
    return c.json({ runs: await storeOf(c).list(owner, limit), store: storeOf(c).kind });
  });

  app.get("/api/runs/:runId", async (c) => {
    const runId = c.req.param("runId");
    const record = RUN_ID_RE.test(runId) ? await storeOf(c).get(runId) : null;
    if (!record) return c.json({ error: "run not found (it may have expired or live on another instance)" }, 404);
    const integrity = record.report
      ? { ledgerRoot: record.report.ledgerRoot, auditHead: record.report.auditHead, ...(await verifyAuditChain(record.report.ledgerRoot, record.audit)) }
      : null;
    return c.json({ run: publicRecord(record), receipts: receiptsOf(record.events), integrity });
  });

  app.post(
    "/api/runs/:runId/actions/:actionId/decision",
    bodyLimit({ maxSize: 4 * 1024, onError: (c) => c.json({ error: "body too large" }, 413) }),
    async (c) => {
      const runId = c.req.param("runId");
      const actionId = c.req.param("actionId");
      if (!decisionLimiter.allow(clientKey(c))) return c.json({ error: "too many decisions from this client, try again in a minute" }, 429);
      const parsed = await readJson(c);
      if (!parsed.ok) return c.json({ error: "body must be JSON" }, 400);
      const body = DecisionSchema.safeParse(parsed.body);
      if (!body.success) return c.json({ error: "invalid decision", issues: formatZodIssues(body.error) }, 400);
      if (!RUN_ID_RE.test(runId)) return c.json({ error: "run not found" }, 404);
      const outcome = await storeOf(c).transact<DecisionOutcome>(runId, async (current) => {
        if (!current) return { value: { ok: false, status: 404, error: "run not found (it may have expired or live on another instance)" } };
        const out = await applyDecision(current, { actionId, ...body.data }, new Date().toISOString());
        return out.ok ? { next: out.record, value: out } : { value: out };
      });
      if (!outcome.ok) {
        const extra = outcome.action ? { action: { id: outcome.action.id, state: outcome.action.approval.state, policy: outcome.action.policy } } : {};
        return c.json({ error: outcome.error, ...extra }, outcome.status);
      }
      return c.json({ run: publicRecord(outcome.record), entry: outcome.entry, integrity: { ledgerRoot: outcome.record.report!.ledgerRoot, auditHead: outcome.entry.hash, valid: true } });
    },
  );

  app.use("/mcp", bodyLimit({ maxSize: 512 * 1024, onError: (c) => c.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "request body too large" } }, 413) }));
  registerMcp(app, {
    version: VERSION,
    allowedOrigins: (c) =>
      (env<EnvLike & { MCP_ALLOWED_ORIGINS?: string }>(c).MCP_ALLOWED_ORIGINS ?? "")
        .split(",")
        .map((o) => o.trim())
        .filter(Boolean),
    triage: async (c, input, onEvent): Promise<TriageOutcome> => {
      const rr = resolveReasoner(c);
      if (!rr.ok) return { ok: false, error: rr.error };
      let p: Prepared;
      if (input.scenarioId) {
        const scenario = getScenario(input.scenarioId);
        if (!scenario) return { ok: false, error: `unknown scenario "${input.scenarioId.slice(0, 40)}"; call list_incident_scenarios` };
        p = prepareBundled(scenario, input.faults, 0);
      } else {
        try {
          p = await ingestPrepared({ ...input.incident!, faults: input.faults }, 0);
        } catch (e) {
          if (e instanceof IngestError) return { ok: false, error: e.message };
          throw e;
        }
      }
      const denied = admit(c);
      if (denied) return { ok: false, error: denied };
      active++;
      try {
        const res = await launchRun({
          store: storeOf(c),
          scenario: p.scenario,
          source: p.source,
          reasoner: rr.r.reasoner,
          byok: rr.r.byok,
          ...(rr.r.sanitize ? { sanitize: rr.r.sanitize } : {}),
          faults: p.faults,
          ownerHash: await ownerOf(c),
          pacingMs: 0,
          ...(p.ingest ? { ingest: p.ingest } : {}),
          ...(onEvent ? { onEvent } : {}),
        });
        return { ok: true, runId: res.runId, report: res.report, error: res.error, ...(p.ingest ? { ingest: p.ingest } : {}) };
      } finally {
        active--;
      }
    },
  });

  app.onError((err, c) => {
    console.error(`unhandled ${err.name}`);
    return c.json({ error: "internal error" }, 500);
  });

  return app;
}

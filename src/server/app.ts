import { type Context, Hono } from "hono";
import { env } from "hono/adapter";
import { streamSSE } from "hono/streaming";
import { type EnvLike, OpenAICompatibleReasoner } from "../core/llm";
import { runIncident } from "../core/orchestrator";
import { getScenario, type Scenario, SCENARIOS } from "../core/scenarios";
import { SimulationReasoner } from "../core/sim";
import { type Fault, FAULTS, type Reasoner } from "../core/types";

export const VERSION = "0.1.0";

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

export function parseRunRequest(scenarioId: unknown, faults: unknown): RunRequest {
  if (typeof scenarioId !== "string" || !scenarioId) return { ok: false, error: "scenario is required" };
  const scenario = getScenario(scenarioId);
  if (!scenario) return { ok: false, error: `unknown scenario "${scenarioId.slice(0, 40)}"` };
  const raw = Array.isArray(faults) ? faults : typeof faults === "string" && faults ? faults.split(",") : [];
  const list: Fault[] = [];
  for (const f of raw) {
    if (typeof f !== "string" || !(FAULTS as readonly string[]).includes(f)) return { ok: false, error: `unknown fault "${String(f).slice(0, 40)}"` };
    if (!list.includes(f as Fault)) list.push(f as Fault);
  }
  return { ok: true, scenario, faults: list };
}

const clientKey = (c: Context): string =>
  c.req.header("cf-connecting-ip") ?? c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ?? "local";

export function createApp(opts: AppOptions = {}) {
  const app = new Hono();
  const factory = opts.reasonerFactory ?? reasonerFromEnv;
  const limiter = new FixedWindowLimiter(opts.runsPerMinutePerClient ?? 20, 60_000);
  const maxActive = opts.maxConcurrentRuns ?? 10;
  const pacing = opts.defaultPacingMs ?? 350;
  let active = 0;

  const admit = (c: Context): string | null => {
    if (!limiter.allow(clientKey(c))) return "too many runs from this client, try again in a minute";
    if (active >= maxActive) return "server is busy, try again shortly";
    return null;
  };

  app.use("/api/*", async (c, next) => {
    await next();
    c.header("x-content-type-options", "nosniff");
    c.header("cache-control", "no-store");
  });

  app.get("/api/health", (c) => c.json({ ok: true, service: "ledgerline", version: VERSION }));

  app.get("/api/config", (c) => {
    const r = factory(env<EnvLike>(c));
    return c.json({ mode: r.mode, model: r.model, faults: FAULTS, version: VERSION });
  });

  app.get("/api/scenarios", (c) =>
    c.json(SCENARIOS.map((s) => ({ id: s.id, title: s.title, report: s.report, startedAt: s.startedAt }))),
  );

  app.get("/api/runs/stream", (c) => {
    const req = parseRunRequest(c.req.query("scenario"), c.req.query("faults"));
    if (!req.ok) return c.json({ error: req.error }, 400);
    const denied = admit(c);
    if (denied) return c.json({ error: denied }, 429);
    const pacingMs = c.req.query("pace") === "0" ? 0 : pacing;
    const reasoner = factory(env<EnvLike>(c));
    active++;
    return streamSSE(c, async (stream) => {
      const controller = new AbortController();
      stream.onAbort(() => controller.abort());
      try {
        await runIncident({
          scenario: req.scenario,
          reasoner,
          faults: req.faults,
          pacingMs,
          signal: controller.signal,
          onEvent: (e) => stream.writeSSE({ event: "run", id: String(e.seq), data: JSON.stringify(e) }),
        });
      } finally {
        active--;
      }
    });
  });

  app.post("/api/runs", async (c) => {
    let body: { scenario?: unknown; faults?: unknown };
    try {
      body = (await c.req.json()) as { scenario?: unknown; faults?: unknown };
    } catch {
      return c.json({ error: "body must be JSON" }, 400);
    }
    const req = parseRunRequest(body.scenario, body.faults);
    if (!req.ok) return c.json({ error: req.error }, 400);
    const denied = admit(c);
    if (denied) return c.json({ error: denied }, 429);
    active++;
    try {
      const result = await runIncident({ scenario: req.scenario, reasoner: factory(env<EnvLike>(c)), faults: req.faults });
      return c.json(result, result.error ? 500 : 200);
    } finally {
      active--;
    }
  });

  app.onError((err, c) => {
    console.error(err);
    return c.json({ error: "internal error" }, 500);
  });

  return app;
}

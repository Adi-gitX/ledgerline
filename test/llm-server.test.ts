import { describe, expect, it, vi } from "vitest";
import { OpenAICompatibleReasoner } from "../src/core/llm";
import { runIncident } from "../src/core/orchestrator";
import { RateLimitError, TransientError } from "../src/core/resilience";
import { getScenario } from "../src/core/scenarios";
import { SimulationReasoner } from "../src/core/sim";
import type { ReasonRequest, RunEvent } from "../src/core/types";
import { createApp, FixedWindowLimiter, parseRunRequest, reasonerFromEnv } from "../src/server/app";

const req: ReasonRequest = { task: "plan", system: "sys", input: { a: 1 }, attempt: 0 };
const jsonResponse = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

describe("OpenAICompatibleReasoner", () => {
  it("sends a JSON-mode chat completion and returns the content", async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => jsonResponse({ choices: [{ message: { content: '{"ok":true}' } }] }));
    const r = new OpenAICompatibleReasoner({ apiKey: "k", baseUrl: "https://api.example.com/v1/", model: "m", fetchImpl: fetchImpl as unknown as typeof fetch });
    await expect(r.generate(req)).resolves.toBe('{"ok":true}');
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("https://api.example.com/v1/chat/completions");
    const body = JSON.parse(String(init?.body)) as { model: string; temperature: number; response_format: unknown; messages: { role: string }[] };
    expect(body.model).toBe("m");
    expect(body.temperature).toBe(0);
    expect(body.response_format).toEqual({ type: "json_object" });
    expect(body.messages.map((m) => m.role)).toEqual(["system", "user"]);
    expect((init?.headers as Record<string, string>).authorization).toBe("Bearer k");
  });

  it("maps 429 to RateLimitError with Retry-After and 5xx to TransientError", async () => {
    const mk = (res: Response) => new OpenAICompatibleReasoner({ apiKey: "k", baseUrl: "https://x", model: "m", fetchImpl: (async () => res) as unknown as typeof fetch });
    const e429 = await mk(jsonResponse({}, 429, { "retry-after": "2" })).generate(req).catch((e: unknown) => e);
    expect(e429).toBeInstanceOf(RateLimitError);
    expect((e429 as RateLimitError).retryAfterMs).toBe(2000);
    await expect(mk(jsonResponse({}, 503)).generate(req)).rejects.toBeInstanceOf(TransientError);
    await expect(mk(jsonResponse({ error: "bad key" }, 401)).generate(req)).rejects.toThrow("401");
  });

  it("drives a full run through a mocked provider, including a 500 retry", async () => {
    const sim = new SimulationReasoner();
    let calls = 0;
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      calls++;
      if (calls === 2) return jsonResponse({ error: "overloaded" }, 500);
      const payload = JSON.parse(String(init.body)) as { messages: { content: string }[] };
      const user = JSON.parse(payload.messages[1]!.content) as { task: ReasonRequest["task"]; input: unknown };
      const content = await sim.generate({ task: user.task, input: user.input, system: "", attempt: 0 });
      return jsonResponse({ choices: [{ message: { content } }] });
    }) as unknown as typeof fetch;
    const reasoner = new OpenAICompatibleReasoner({ apiKey: "k", baseUrl: "https://x", model: "mock-model", fetchImpl });
    const r = await runIncident({ scenario: getScenario("checkout-5xx")!, reasoner, sleep: async () => {} });
    expect(r.report?.mode).toBe("llm");
    expect(r.report?.model).toBe("mock-model");
    expect(r.report?.rootCause?.suspectDeployId).toBe("d-482");
    expect(r.report?.stats.modelRetries).toBe(1);
  });
});

describe("reasonerFromEnv", () => {
  it("uses simulation without a key and the LLM with one", () => {
    expect(reasonerFromEnv({}).mode).toBe("simulation");
    const live = reasonerFromEnv({ LLM_API_KEY: "k", LLM_MODEL: "llama-3.3-70b-versatile" });
    expect(live.mode).toBe("llm");
    expect(live.model).toBe("llama-3.3-70b-versatile");
  });
});

describe("parseRunRequest and limiter", () => {
  it("validates scenario and faults", () => {
    expect(parseRunRequest("checkout-5xx", "rate_limit,rate_limit")).toMatchObject({ ok: true, faults: ["rate_limit"] });
    expect(parseRunRequest("nope", undefined)).toMatchObject({ ok: false });
    expect(parseRunRequest("checkout-5xx", ["bogus"])).toMatchObject({ ok: false });
    expect(parseRunRequest(undefined, undefined)).toMatchObject({ ok: false });
  });

  it("limits per key per window", () => {
    let now = 0;
    const l = new FixedWindowLimiter(2, 1000, () => now);
    expect([l.allow("a"), l.allow("a"), l.allow("a"), l.allow("b")]).toEqual([true, true, false, true]);
    now = 1000;
    expect(l.allow("a")).toBe(true);
  });
});

describe("HTTP API", () => {
  const app = createApp({ defaultPacingMs: 0 });

  it("GET /api/health", async () => {
    const res = await app.request("/api/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, service: "ledgerline" });
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("GET /api/config reports simulation mode without a key", async () => {
    const res = await app.request("/api/config");
    expect(await res.json()).toMatchObject({ mode: "simulation", model: "deterministic-heuristics-v1" });
  });

  it("GET /api/scenarios lists the bundled incidents", async () => {
    const list = (await (await app.request("/api/scenarios")).json()) as { id: string }[];
    expect(list.map((s) => s.id)).toEqual(["checkout-5xx", "search-latency", "auth-oom"]);
  });

  it("POST /api/runs returns a full report", async () => {
    const res = await app.request("/api/runs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ scenario: "auth-oom", faults: ["unsafe_action"] }) });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { report: { rootCause: { suspectDeployId: string }; actions: { policy: { decision: string } }[] } };
    expect(body.report.rootCause.suspectDeployId).toBe("d-77");
    expect(body.report.actions.some((a) => a.policy.decision === "blocked")).toBe(true);
  });

  it("POST /api/runs rejects bad input", async () => {
    expect((await app.request("/api/runs", { method: "POST", body: "not json" })).status).toBe(400);
    expect((await app.request("/api/runs", { method: "POST", body: JSON.stringify({ scenario: "x" }) })).status).toBe(400);
  });

  it("GET /api/runs/stream streams SSE events through run.completed", async () => {
    const res = await app.request("/api/runs/stream?scenario=checkout-5xx&pace=0");
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const text = await res.text();
    const events = text
      .split("\n")
      .filter((l) => l.startsWith("data: "))
      .map((l) => JSON.parse(l.slice(6)) as RunEvent);
    expect(events[0]?.type).toBe("run.started");
    expect(events.at(-1)?.type).toBe("run.completed");
    expect(text).toContain("event: run");
  });

  it("rate limits a noisy client", async () => {
    const tight = createApp({ defaultPacingMs: 0, runsPerMinutePerClient: 1 });
    const call = () => tight.request("/api/runs", { method: "POST", headers: { "x-forwarded-for": "1.2.3.4" }, body: JSON.stringify({ scenario: "checkout-5xx" }) });
    expect((await call()).status).toBe(200);
    expect((await call()).status).toBe(429);
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { SimulationReasoner } from "../src/core/sim";
import { MemoryRunStore } from "../src/core/store";
import type { ReasonRequest, Report } from "../src/core/types";
import { checkBaseUrl, makeRedactor, readByok } from "../src/server/byok";
import { createApp } from "../src/server/app";

const KEY = "sk-test-SECRET-1234567890abcdef";
const hdrs = (h: Record<string, string>) => (name: string) => h[name];
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** A fake OpenAI-compatible provider that answers with the simulation heuristics. */
function fakeProvider(onCall?: (url: string, init: RequestInit) => Response | undefined) {
  const sim = new SimulationReasoner();
  const calls: { url: string; auth: string | undefined }[] = [];
  const impl = (async (url: string, init: RequestInit) => {
    calls.push({ url, auth: (init.headers as Record<string, string>).authorization });
    const override = onCall?.(url, init);
    if (override) return override;
    const payload = JSON.parse(String(init.body)) as { messages: { content: string }[] };
    const user = JSON.parse(payload.messages[1]!.content) as { task: ReasonRequest["task"]; input: unknown };
    return json({ choices: [{ message: { content: await sim.generate({ task: user.task, input: user.input, system: "", attempt: 0 }) } }] });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("readByok and the SSRF policy", () => {
  it("is off without a key and fills provider defaults with one", () => {
    expect(readByok(hdrs({}), {})).toEqual({ kind: "none" });
    expect(readByok(hdrs({ "x-llm-api-key": KEY }), {})).toEqual({ kind: "ok", config: { apiKey: KEY, baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini" } });
    expect(readByok(hdrs({ "x-llm-api-key": KEY, "x-llm-base-url": "https://api.groq.com/openai/v1/" }), {})).toMatchObject({ kind: "ok", config: { baseUrl: "https://api.groq.com/openai/v1", model: "llama-3.3-70b-versatile" } });
  });

  it("rejects malformed keys and models", () => {
    expect(readByok(hdrs({ "x-llm-api-key": "short" }), {}).kind).toBe("error");
    expect(readByok(hdrs({ "x-llm-api-key": "has spaces in it" }), {}).kind).toBe("error");
    expect(readByok(hdrs({ "x-llm-api-key": KEY, "x-llm-model": "gpt 4; rm -rf" }), {}).kind).toBe("error");
    expect(readByok(hdrs({ "x-llm-api-key": KEY, "x-llm-base-url": "https://llm.example.com/v1" }), { BYOK_ALLOWED_HOSTS: "llm.example.com" })).toMatchObject({ kind: "error", error: expect.stringContaining("x-llm-model is required") });
  });

  it("blocks plain http, credentials, unlisted hosts, odd ports and private addresses", () => {
    const deny = (url: string, env: { BYOK_ALLOWED_HOSTS?: string } = {}) => expect(checkBaseUrl(url, env).ok, url).toBe(false);
    deny("http://api.openai.com/v1");
    deny("https://user:pass@api.openai.com/v1");
    deny("https://evil.example.com/v1");
    deny("https://api.openai.com:8443/v1");
    deny("https://169.254.169.254/latest", { BYOK_ALLOWED_HOSTS: "*" });
    deny("https://10.0.0.5/v1", { BYOK_ALLOWED_HOSTS: "*" });
    deny("https://localhost/v1", { BYOK_ALLOWED_HOSTS: "*" });
    deny("https://[::1]/v1", { BYOK_ALLOWED_HOSTS: "*" });
    deny("https://metadata.internal/v1", { BYOK_ALLOWED_HOSTS: "*" });
    deny("not a url");
    expect(checkBaseUrl("https://api.openai.com/v1", {}).ok).toBe(true);
    expect(checkBaseUrl("https://llm.example.com/v1", { BYOK_ALLOWED_HOSTS: "llm.example.com" }).ok).toBe(true);
    expect(checkBaseUrl("https://any-public.example.org/v1", { BYOK_ALLOWED_HOSTS: "*" }).ok).toBe(true);
  });
});

describe("makeRedactor", () => {
  it("removes the key, masked echoes of it and common key shapes", () => {
    const r = makeRedactor([KEY]);
    expect(r(`bad key ${KEY} here`)).toBe("bad key [REDACTED] here");
    expect(r("Incorrect API key provided: sk-test-************************cdef.")).not.toMatch(/sk-test|cdef/);
    expect(r("Authorization: Bearer abc.def.ghi")).toBe("Authorization: [REDACTED]");
    expect(r("other key sk-proj-abcdefghijklmnop leaked")).toBe("other key [REDACTED] leaked");
    expect(r("ordinary log line with no secrets")).toBe("ordinary log line with no secrets");
  });
});

describe("BYOK over HTTP", () => {
  const post = (app: ReturnType<typeof createApp>, path: string, headers: Record<string, string>, body: unknown = { scenario: "checkout-5xx" }) =>
    app.request(path, { method: "POST", headers: { "content-type": "application/json", "x-ledgerline-client": "client-byok-000000000", ...headers }, body: JSON.stringify(body) });

  it("runs on the caller's provider and records only that a BYOK model was used", async () => {
    const provider = fakeProvider();
    const store = new MemoryRunStore();
    const app = createApp({ defaultPacingMs: 0, store, byokFetch: provider.impl });
    const res = await post(app, "/api/runs", { "x-llm-api-key": KEY, "x-llm-base-url": "https://api.groq.com/openai/v1", "x-llm-model": "llama-3.3-70b-versatile" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { runId: string; report: Report };
    expect(body.report).toMatchObject({ mode: "llm", model: "llama-3.3-70b-versatile" });
    expect(body.report.rootCause?.suspectDeployId).toBe("d-482");
    expect(provider.calls[0]).toEqual({ url: "https://api.groq.com/openai/v1/chat/completions", auth: `Bearer ${KEY}` });
    const stored = await store.get(body.runId);
    expect(stored).toMatchObject({ byok: true, mode: "llm", model: "llama-3.3-70b-versatile" });
    expect(JSON.stringify(stored)).not.toContain(KEY);
  });

  it("rejects an unsafe base URL with 400 before anything runs", async () => {
    const provider = fakeProvider();
    const app = createApp({ defaultPacingMs: 0, byokFetch: provider.impl });
    const res = await post(app, "/api/runs", { "x-llm-api-key": KEY, "x-llm-base-url": "http://169.254.169.254/latest" });
    expect(res.status).toBe(400);
    expect(provider.calls).toHaveLength(0);
  });

  it("never leaks the key when the provider echoes it back, in JSON, SSE, the store or logs", async () => {
    const echo = { error: { message: `Incorrect API key provided: ${KEY}. Also seen as sk-test-********************cdef.` } };
    const provider = fakeProvider(() => json(echo, 401));
    const store = new MemoryRunStore();
    const app = createApp({ defaultPacingMs: 0, store, byokFetch: provider.impl, runsPerMinutePerClient: 1000 });
    const logs: string[] = [];
    for (const m of ["log", "error", "warn", "info"] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void logs.push(a.map(String).join(" ")));

    const sync = await post(app, "/api/runs", { "x-llm-api-key": KEY });
    const syncText = await sync.text();
    expect(sync.status).toBe(500);
    expect(syncText).toContain("[REDACTED]");
    const sse = await (await post(app, "/api/runs/stream", { "x-llm-api-key": KEY }, { scenario: "auth-oom", pace: 0 })).text();
    const { runId } = JSON.parse(syncText) as { runId: string };
    const detail = await (await app.request(`/api/runs/${runId}`)).text();
    const list = await (await app.request("/api/runs", { headers: { "x-ledgerline-client": "client-byok-000000000" } })).text();
    const stored = JSON.stringify(await store.get(runId));

    for (const text of [syncText, sse, detail, list, stored, logs.join("\n")]) {
      expect(text).not.toContain(KEY);
      expect(text).not.toContain("SECRET-1234");
      expect(text).not.toMatch(/sk-test-\*+cdef/);
    }
  });

  it("redacts the server's own LLM key from public responses too", async () => {
    const SERVER_KEY = "sk-server-ABCDEFGH12345678";
    vi.stubEnv("LLM_API_KEY", SERVER_KEY);
    vi.stubGlobal("fetch", (async () => json({ error: { message: `invalid key ${SERVER_KEY}` } }, 401)) as unknown as typeof fetch);
    const app = createApp({ defaultPacingMs: 0 });
    const res = await post(app, "/api/runs", {});
    const text = await res.text();
    expect(text).toContain("[REDACTED]");
    expect(text).not.toContain(SERVER_KEY);
    vi.unstubAllGlobals();
  });
});

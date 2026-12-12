import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { SAMPLE_INCIDENT } from "../src/core/samples";
import { MemoryRunStore } from "../src/core/store";
import { createApp } from "../src/server/app";
import { MCP_PROTOCOL_VERSIONS, MCP_TOOLS, MCP_ZOD } from "../src/server/mcp";
import { parseSse } from "./helpers";

const store = new MemoryRunStore();
const app = createApp({ defaultPacingMs: 0, store, runsPerMinutePerClient: 1000 });
let nextId = 1;
const rpc = async (method: string, params?: unknown, headers: Record<string, string> = {}) => {
  const res = await app.request("/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, ...(params ? { params } : {}) }) });
  return { status: res.status, body: (await res.json()) as { result?: any; error?: { code: number; message: string } } };
};
const call = async (name: string, args: unknown) => (await rpc("tools/call", { name, arguments: args })).body.result as { isError?: boolean; structuredContent: any; content: { type: string; text: string }[] };
const raw = (body: string, headers: Record<string, string> = {}) => app.request("/mcp", { method: "POST", headers: { "content-type": "application/json", ...headers }, body });

describe("MCP lifecycle and transport", () => {
  it("negotiates the protocol version during initialize", async () => {
    const a = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    expect(a.body.result).toMatchObject({ protocolVersion: "2025-06-18", capabilities: { tools: { listChanged: false } }, serverInfo: { name: "ledgerline" } });
    const b = await rpc("initialize", { protocolVersion: "1999-01-01", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    expect(b.body.result.protocolVersion).toBe(MCP_PROTOCOL_VERSIONS[0]);
  });

  it("answers ping, accepts notifications and client responses with 202", async () => {
    expect((await rpc("ping")).body.result).toEqual({});
    const note = await raw(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
    expect(note.status).toBe(202);
    expect(await note.text()).toBe("");
    expect((await raw(JSON.stringify({ jsonrpc: "2.0", id: 9, result: {} }))).status).toBe(202);
  });

  it("returns JSON-RPC errors for malformed traffic", async () => {
    const parse = await raw("{oops");
    expect(parse.status).toBe(400);
    expect(((await parse.json()) as { error: { code: number } }).error.code).toBe(-32700);
    expect(((await (await raw("[]")).json()) as { error: { code: number } }).error.code).toBe(-32600);
    expect(((await (await raw(JSON.stringify({ id: 1, method: "ping" }))).json()) as { error: { code: number } }).error.code).toBe(-32600);
    expect((await rpc("resources/list")).body.error?.code).toBe(-32601);
    expect((await rpc("tools/call", { name: "rm_rf", arguments: {} })).body.error?.code).toBe(-32602);
  });

  it("enforces protocol version, origin and method rules", async () => {
    expect((await rpc("ping", undefined, { "mcp-protocol-version": "2020-01-01" })).status).toBe(400);
    expect((await rpc("ping", undefined, { "mcp-protocol-version": "2025-06-18" })).status).toBe(200);
    expect((await rpc("ping", undefined, { origin: "https://evil.example" })).status).toBe(403);
    expect((await rpc("ping", undefined, { origin: "http://localhost" })).status).toBe(200);
    const get = await app.request("/mcp");
    expect(get.status).toBe(405);
    expect(get.headers.get("allow")).toBe("POST");
    expect((await app.request("/mcp", { method: "DELETE" })).status).toBe(405);
    expect((await raw(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { pad: "x".repeat(600 * 1024) } }))).status).toBe(413);
  });
});

describe("MCP tools", () => {
  it("lists three tools whose JSON Schemas match their Zod schemas", async () => {
    const { tools } = (await rpc("tools/list")).body.result as { tools: typeof MCP_TOOLS };
    expect(tools.map((t) => t.name)).toEqual(["list_incident_scenarios", "triage_incident", "verify_claim_against_receipts"]);
    const keysAndRequired = (shape: Record<string, z.ZodTypeAny>) => ({ keys: Object.keys(shape).sort(), required: Object.keys(shape).filter((k) => !shape[k]!.isOptional()).sort() });
    const json = (s: { properties: object; required?: readonly string[] }) => ({ keys: Object.keys(s.properties).sort(), required: [...(s.required ?? [])].sort() });
    const triage = MCP_TOOLS[1].inputSchema;
    expect(json(triage)).toEqual(keysAndRequired(MCP_ZOD.triage_incident.innerType().shape));
    expect(json(triage.properties.incident)).toEqual(keysAndRequired(MCP_ZOD.incident.shape));
    expect(json(MCP_TOOLS[2].inputSchema)).toEqual(keysAndRequired(MCP_ZOD.verify_claim_against_receipts.shape));
  });

  it("list_incident_scenarios returns the bundled scenarios and faults", async () => {
    const r = await call("list_incident_scenarios", {});
    expect(r.structuredContent.scenarios.map((s: { id: string }) => s.id)).toEqual(["checkout-5xx", "search-latency", "auth-oom"]);
    expect(r.structuredContent.faults).toContain("unsafe_action");
    expect(JSON.parse(r.content[0]!.text)).toEqual(r.structuredContent);
  });

  it("triage_incident runs a bundled scenario, persists it and returns verified findings with receipt hashes", async () => {
    const r = await call("triage_incident", { scenarioId: "checkout-5xx" });
    expect(r.isError).toBeUndefined();
    const s = r.structuredContent;
    expect(s.rootCause.suspectDeployId).toBe("d-482");
    expect(s.rootCause.citations.every((c: { receiptId: string }) => /^r_[0-9a-f]{10}$/.test(c.receiptId))).toBe(true);
    expect(s.ledgerRoot).toMatch(/^[0-9a-f]{64}$/);
    expect(s.uiPath).toBe(`/?run=${s.runId}`);
    expect(s.actions.find((a: { kind: string }) => a.kind === "rollback_deploy")).toMatchObject({ decision: "needs_approval", state: "pending_approval" });
    expect((await app.request(`/api/runs/${s.runId}`)).status).toBe(200);
  });

  it("triage_incident runs a pasted incident, and its blocked action cannot be approved over HTTP", async () => {
    const r = await call("triage_incident", { incident: SAMPLE_INCIDENT, faults: ["unsafe_action"] });
    const s = r.structuredContent;
    expect(s.ingest.service).toBe("orders");
    expect(s.rootCause.suspectDeployId).toBe("d-2");
    const blocked = s.actions.find((a: { state: string }) => a.state === "blocked");
    const res = await app.request(`/api/runs/${s.runId}/actions/${blocked.id}/decision`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ decision: "approved", operator: "agent" }) });
    expect(res.status).toBe(409);
  });

  it("reports bad triage arguments as tool errors the calling model can read", async () => {
    expect((await call("triage_incident", {})).isError).toBe(true);
    expect((await call("triage_incident", { scenarioId: "checkout-5xx", incident: SAMPLE_INCIDENT })).isError).toBe(true);
    const unknown = await call("triage_incident", { scenarioId: "nope" });
    expect(unknown.isError).toBe(true);
    expect(unknown.content[0]!.text).toContain("list_incident_scenarios");
    const noTs = await call("triage_incident", { incident: { title: "No times", report: "A report that is long enough to pass.", logs: "ERROR broken" } });
    expect(noTs.content[0]!.text).toContain("will not invent a timeline");
  });

  it("verify_claim_against_receipts verifies a grounded, corroborated claim", async () => {
    const r = await call("verify_claim_against_receipts", {
      claim: "Deploy d-9 cut POOL_MAX to 5 and checkout errors followed.",
      suspectDeployId: "d-9",
      receipts: [
        { id: "deploys", tool: "github_deploys", output: "d-9 payments 2026-12-12T10:00:00Z changed POOL_MAX=5" },
        { tool: "datadog_logs", output: "10:02 ERROR checkout failed: pool exhausted (max=5)" },
      ],
      citations: [
        { receiptId: "deploys", quote: "d-9 payments 2026-12-12T10:00:00Z changed POOL_MAX=5" },
        { receiptId: "r_placeholder", quote: "checkout failed: pool exhausted (max=5)" },
      ],
    });
    expect(r.structuredContent.status).toBe("unsupported");
    const ledgerIds = r.structuredContent.receipts.map((x: { id: string }) => x.id);
    const fixed = await call("verify_claim_against_receipts", {
      claim: "Deploy d-9 cut POOL_MAX to 5 and checkout errors followed.",
      suspectDeployId: "d-9",
      receipts: [
        { id: "deploys", tool: "github_deploys", output: "d-9 payments 2026-12-12T10:00:00Z changed POOL_MAX=5" },
        { tool: "datadog_logs", output: "10:02 ERROR checkout failed: pool exhausted (max=5)" },
      ],
      citations: [
        { receiptId: "deploys", quote: "d-9 payments 2026-12-12T10:00:00Z changed POOL_MAX=5" },
        { receiptId: ledgerIds[1], quote: "checkout failed: pool exhausted (max=5)" },
      ],
    });
    expect(fixed.structuredContent).toMatchObject({ status: "verified", verified: true, ungroundedNumbers: [] });
    expect(fixed.structuredContent.checks[0].canonicalId).toBe(ledgerIds[0]);
    expect(fixed.structuredContent.rule).toMatchObject({ minVerifiedQuotes: 2, minDistinctTools: 2 });
  });

  it("verify_claim_against_receipts catches invented numbers and paraphrased quotes", async () => {
    const receipts = [
      { id: "m", tool: "prometheus", output: "p99 latency peak=2004ms at 10:05" },
      { id: "l", tool: "loki", output: "ERROR upstream timeout after 2000ms" },
    ];
    const invented = await call("verify_claim_against_receipts", {
      claim: "Latency hit 9800ms after the upstream timed out.",
      receipts,
      citations: [{ receiptId: "m", quote: "p99 latency peak=2004ms" }, { receiptId: "l", quote: "upstream timeout after 2000ms" }],
    });
    expect(invented.structuredContent.status).toBe("unsupported");
    expect(invented.structuredContent.ungroundedNumbers).toEqual(["9800"]);
    const paraphrase = await call("verify_claim_against_receipts", {
      claim: "The upstream was slow and requests timed out.",
      receipts,
      final: false,
      citations: [{ receiptId: "l", quote: "upstream was very slow" }, { receiptId: "zzz", quote: "something that does not exist" }],
    });
    expect(paraphrase.structuredContent.status).toBe("rejected");
    expect(paraphrase.structuredContent.checks.map((c: { reason: string }) => c.reason)).toEqual([expect.stringContaining("not found verbatim"), expect.stringContaining("does not exist")]);
    expect((await call("verify_claim_against_receipts", { claim: "short" })).isError).toBe(true);
  });

  it("streams progress notifications for triage when the client sends a progress token", async () => {
    const res = await app.request("/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 77, method: "tools/call", params: { name: "triage_incident", arguments: { scenarioId: "auth-oom" }, _meta: { progressToken: "tok-1" } } }),
    });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const frames = parseSse(await res.text()).map((f) => f.data as { method?: string; id?: number; params?: { progress: number; progressToken: string }; result?: { structuredContent: { rootCause: { suspectDeployId: string } } } });
    const progress = frames.filter((f) => f.method === "notifications/progress");
    expect(progress.length).toBeGreaterThanOrEqual(7);
    expect(progress.every((p, i) => p.params!.progress === i + 1 && p.params!.progressToken === "tok-1")).toBe(true);
    const final = frames.at(-1)!;
    expect(final.id).toBe(77);
    expect(final.result!.structuredContent.rootCause.suspectDeployId).toBe("d-77");
  });
});

describe("interop with the official MCP TypeScript SDK client", () => {
  it("connects, lists tools and calls all three tools", async () => {
    const transport = new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), {
      fetch: async (url: string | URL, init?: RequestInit) => app.request(String(url), init),
    });
    const client = new Client({ name: "ledgerline-test", version: "1.0.0" });
    await client.connect(transport);
    expect(client.getServerVersion()?.name).toBe("ledgerline");
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["list_incident_scenarios", "triage_incident", "verify_claim_against_receipts"]);
    const list = await client.callTool({ name: "list_incident_scenarios", arguments: {} });
    expect((list.structuredContent as { scenarios: unknown[] }).scenarios).toHaveLength(3);
    const triage = await client.callTool({ name: "triage_incident", arguments: { scenarioId: "search-latency" } });
    expect((triage.structuredContent as { rootCause: { category: string } }).rootCause.category).toBe("upstream_dependency");
    const verify = await client.callTool({
      name: "verify_claim_against_receipts",
      arguments: { claim: "Nothing in the receipts mentions 42 errors.", receipts: [{ tool: "logs", output: "all quiet" }], citations: [{ receiptId: "x", quote: "all quiet tonight" }] },
    });
    expect((verify.structuredContent as { verified: boolean }).verified).toBe(false);
    await client.close();
  });
});

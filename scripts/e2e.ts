/**
 * Live end-to-end checks over real HTTP.
 *   npm run e2e                          boots the Node server on a free port, checks it, stops it
 *   npm run e2e -- http://127.0.0.1:8787 checks a server that is already running (Node or wrangler dev)
 */
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { SAMPLE_INCIDENT } from "../src/core/samples";

type Json = any;
const results: { name: string; ok: boolean; detail: string }[] = [];
const CLIENT = "e2e-client-0123456789abcdef";

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as { port: number }).port;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

async function check(name: string, fn: () => Promise<string>): Promise<void> {
  try {
    results.push({ name, ok: true, detail: await fn() });
  } catch (e) {
    results.push({ name, ok: false, detail: e instanceof Error ? e.message : String(e) });
  }
}

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message);
}

function sseData(text: string): Json[] {
  return text
    .split(/\r?\n\r?\n/)
    .map((block) => block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("\n"))
    .filter(Boolean)
    .map((d) => JSON.parse(d));
}

async function main(): Promise<void> {
  let base = process.argv[2];
  let child: ReturnType<typeof spawn> | undefined;
  if (!base) {
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    child = spawn(process.execPath, ["--import", "tsx", "src/server/node.ts"], { env: { ...process.env, PORT: String(port), LLM_API_KEY: "" }, stdio: "ignore" });
    const deadline = Date.now() + 20_000;
    for (;;) {
      try {
        if ((await fetch(`${base}/api/health`)).ok) break;
      } catch {
        /* not up yet */
      }
      if (Date.now() > deadline) throw new Error("server did not start within 20s");
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  const get = (path: string) => fetch(base + path, { headers: { "x-ledgerline-client": CLIENT } });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(base + path, { method: "POST", headers: { "content-type": "application/json", "x-ledgerline-client": CLIENT, ...headers }, body: JSON.stringify(body) });
  let rpcId = 1;
  const rpc = async (method: string, params?: unknown) => {
    const res = await post("/mcp", { jsonrpc: "2.0", id: rpcId++, method, ...(params ? { params } : {}) }, { accept: "application/json, text/event-stream" });
    return { status: res.status, body: (await res.json()) as Json };
  };

  await check("GET /api/health", async () => {
    const body = (await (await get("/api/health")).json()) as Json;
    assert(body.ok === true, "health not ok");
    return `version ${body.version}`;
  });

  await check("GET /api/config", async () => {
    const body = (await (await get("/api/config")).json()) as Json;
    return `mode ${body.mode}, store ${body.store}`;
  });

  let customRun: Json;
  await check("POST /api/runs/custom (sample crash)", async () => {
    const res = await post("/api/runs/custom", SAMPLE_INCIDENT);
    assert(res.status === 200, `status ${res.status}`);
    customRun = await res.json();
    assert(customRun.report.rootCause?.suspectDeployId === "d-2", "root cause is not deploy d-2");
    return `${customRun.runId}: ${customRun.report.status}, service ${customRun.ingest.service}`;
  });

  await check("POST /api/runs/custom/stream", async () => {
    const res = await post("/api/runs/custom/stream", { ...SAMPLE_INCIDENT, pace: 0 });
    const events = sseData(await res.text());
    assert(events[0]?.type === "run.started" && events[1]?.type === "ingest.summary", "unexpected first events");
    assert(events.at(-1)?.type === "run.completed", "stream did not complete");
    return `${events.length} events`;
  });

  await check("POST decision: approve rollback -> 200", async () => {
    const action = customRun.report.actions.find((a: Json) => a.action.kind === "rollback_deploy");
    const res = await post(`/api/runs/${customRun.runId}/actions/${action.id}/decision`, { decision: "approved", operator: "e2e", note: "verified by e2e" });
    assert(res.status === 200, `status ${res.status}`);
    const body = (await res.json()) as Json;
    assert(body.integrity.valid === true, "audit chain invalid");
    return `audit entry ${body.entry.hash.slice(0, 12)}`;
  });

  await check("GET /api/runs/:id integrity", async () => {
    const body = (await (await get(`/api/runs/${customRun.runId}`)).json()) as Json;
    assert(body.integrity.valid === true && body.run.audit.length === 1, "integrity or audit mismatch");
    return `status ${body.run.status}, ${body.receipts.length} receipts`;
  });

  await check("POST decision on blocked DROP TABLE -> 409", async () => {
    const run = (await (await post("/api/runs", { scenario: "auth-oom", faults: ["unsafe_action"] })).json()) as Json;
    const blocked = run.report.actions.find((a: Json) => a.approval.state === "blocked");
    const res = await post(`/api/runs/${run.runId}/actions/${blocked.id}/decision`, { decision: "approved", operator: "e2e" });
    assert(res.status === 409, `expected 409, got ${res.status}`);
    return ((await res.json()) as Json).error.slice(0, 60);
  });

  await check("GET /api/runs lists this client's runs", async () => {
    const body = (await (await get("/api/runs")).json()) as Json;
    assert(body.runs.length >= 2, "expected at least two runs");
    return `${body.runs.length} runs`;
  });

  await check("MCP initialize", async () => {
    const { body } = await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "e2e", version: "1" } });
    assert(body.result?.serverInfo?.name === "ledgerline", "bad initialize result");
    return `protocol ${body.result.protocolVersion}`;
  });

  await check("MCP tools/list", async () => {
    const { body } = await rpc("tools/list");
    const names = body.result.tools.map((t: Json) => t.name);
    assert(names.length === 3, "expected 3 tools");
    return names.join(", ");
  });

  await check("MCP tools/call triage_incident", async () => {
    const { body } = await rpc("tools/call", { name: "triage_incident", arguments: { scenarioId: "checkout-5xx", faults: ["hallucinated_citation"] } });
    const s = body.result.structuredContent;
    assert(s.rootCause?.suspectDeployId === "d-482", "root cause mismatch");
    assert(s.rejected.some((r: Json) => r.status === "rejected"), "hallucination was not rejected");
    return `${s.runId}, ${s.rejected.length} rejected claim(s)`;
  });

  await check("MCP tools/call verify_claim_against_receipts", async () => {
    const { body } = await rpc("tools/call", {
      name: "verify_claim_against_receipts",
      arguments: { claim: "Latency hit 9800ms after deploy d-1.", receipts: [{ tool: "metrics", output: "p99 peak=2004ms" }], citations: [{ receiptId: "x", quote: "p99 peak=2004ms" }] },
    });
    assert(body.result.structuredContent.verified === false, "invented number was verified");
    return `status ${body.result.structuredContent.status}, ungrounded ${body.result.structuredContent.ungroundedNumbers.join(",")}`;
  });

  await check("GET /mcp -> 405", async () => {
    const res = await fetch(`${base}/mcp`);
    assert(res.status === 405, `status ${res.status}`);
    return "stateless transport";
  });

  child?.kill();
  const width = Math.max(...results.map((r) => r.name.length));
  console.log(`\nLedgerline e2e against ${base}\n`);
  for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name.padEnd(width)}  ${r.detail}`);
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

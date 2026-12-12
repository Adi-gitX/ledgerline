import type { Context, Hono } from "hono";
import { INCIDENT_LIMITS } from "../core/limits";
import { SCENARIOS } from "../core/scenarios";
import { toolCatalog } from "../core/tools";
import { FAULTS } from "../core/types";
import { MCP_TOOLS } from "./mcp";

/**
 * Files for crawlers and language models: robots.txt, sitemap.xml, llms.txt and llms-full.txt.
 * They are built per request from the request's own origin and from the same
 * scenario, fault, tool and limit definitions the app runs, so they stay correct on any host and
 * never drift from the code. Served by the worker on Cloudflare (see run_worker_first) and by
 * the same routes on Node.
 */

export const REPO_URL = "https://github.com/Adi-gitX/ledgerline";
const AUTHOR = "Adithya Kammati";
const SUMMARY =
  "Multi-agent incident investigation where every claim must quote a content-hashed tool receipt, pass a deterministic (non-LLM) verifier and clear a policy gate before anyone acts on it.";
const SCORE_RULE = "score = round(min(1, 0.25 x distinct tools among passing checks + 0.1 x passing checks) x 100) / 100";

export const DISCOVERY_PATHS = ["/robots.txt", "/sitemap.xml", "/llms.txt", "/llms-full.txt"] as const;

const originOf = (c: Context): string => new URL(c.req.url).origin;

function text(c: Context, body: string, type = "text/plain; charset=utf-8") {
  c.header("content-type", type);
  c.header("cache-control", "public, max-age=3600");
  c.header("x-content-type-options", "nosniff");
  return c.body(body);
}

export function robotsTxt(origin: string): string {
  return [
    "# Ledgerline: the app, its documentation and three read-only API descriptions are public.",
    "# The rest of the API and the MCP endpoint start work on the server, so crawlers are asked to leave them alone.",
    "User-agent: *",
    "Allow: /",
    "Allow: /llms.txt",
    "Allow: /llms-full.txt",
    "Allow: /api/health",
    "Allow: /api/config",
    "Allow: /api/scenarios",
    "Disallow: /api/",
    "Disallow: /mcp",
    "",
    `Sitemap: ${origin}/sitemap.xml`,
    "",
  ].join("\n");
}

export function sitemapXml(origin: string, version: string): string {
  const urls = [
    { loc: `${origin}/`, priority: "1.0" },
    { loc: `${origin}/llms.txt`, priority: "0.6" },
    { loc: `${origin}/llms-full.txt`, priority: "0.5" },
  ];
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<!-- Ledgerline ${version} -->`,
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...urls.map((u) => `  <url><loc>${u.loc}</loc><changefreq>weekly</changefreq><priority>${u.priority}</priority></url>`),
    "</urlset>",
    "",
  ].join("\n");
}

/** llms.txt in the llmstxt.org shape: a title, a one-line summary, then sections of links. */
export function llmsTxt(origin: string, version: string): string {
  return [
    "# Ledgerline",
    "",
    `> ${SUMMARY}`,
    "",
    `Version ${version}, MIT licensed, by ${AUTHOR}. It runs on Node and on Cloudflare Workers from one codebase (TypeScript, Hono, Zod). Without a model key it runs in a clearly labelled simulation mode: deterministic heuristics stand in for the four reasoning agents, while tools, receipts, verification, retries and policy are the real code paths.`,
    "",
    "## Docs",
    "",
    `- [Full reference for language models](${origin}/llms-full.txt): pipeline, verifier rule, policy, API, MCP tools, limits`,
    `- [README](${REPO_URL}#readme): what the demo shows, architecture, failure handling, deploy steps`,
    `- [Design system](${REPO_URL}/blob/main/DESIGN.md): the UI's tokens, layout and accessibility rules`,
    "",
    "## Try it",
    "",
    `- [Web app](${origin}/): start an investigation on a bundled incident or paste your own`,
    `- [Sample pasted incident](${origin}/?sample=1): opens the dialog with a realistic Redis pool outage filled in`,
    "",
    "## API",
    "",
    `- [Health](${origin}/api/health): liveness and version`,
    `- [Config](${origin}/api/config): mode, model, injectable faults, store kind and input limits`,
    `- [Scenarios](${origin}/api/scenarios): the bundled incidents`,
    `- MCP Streamable HTTP endpoint: POST ${origin}/mcp (tools: ${MCP_TOOLS.map((t) => t.name).join(", ")})`,
    "",
    "## Optional",
    "",
    `- [Source code](${REPO_URL})`,
    `- [Tests](${REPO_URL}/tree/main/test): Vitest suite covering the verifier, policy, audit chain, ingestion, API, MCP and UI model`,
    "",
  ].join("\n");
}

export function llmsFullTxt(origin: string, version: string): string {
  const tools = toolCatalog();
  const L = INCIDENT_LIMITS;
  return [
    `# Ledgerline ${version}: full reference`,
    "",
    `> ${SUMMARY}`,
    "",
    "## The rule",
    "",
    "An agent can only claim what it can quote. Every tool output is committed to an append-only receipt ledger under a SHA-256 content id. Agents cite evidence as a receipt id plus a verbatim quote. A deterministic verifier, with no model involved, checks every quote and every number against the ledger before anything reaches the report. A policy engine (the guardian) then sorts each proposed fix into auto, needs approval or blocked. Ledgerline never executes an action; a named person approves or rejects gated ones, and each decision is appended to a SHA-256 hash chain anchored to the ledger root.",
    "",
    "## Pipeline",
    "",
    "1. Planner: reads the report and plans the first wave of tool calls.",
    "2. Investigator: runs the planned tools in parallel and commits every output as a receipt.",
    "3. Analyst: writes hypotheses that must quote receipts, and asks for more evidence.",
    "4. Verifier: checks every quote and number against the ledger. Deterministic code. Rejected claims go back to the analyst with the reason.",
    "5. Remediator: proposes fixes for verified findings only.",
    "6. Guardian: sorts each proposal into auto, needs approval or blocked. Deterministic policy.",
    "7. Reporter: writes the postmortem from verified claims only. If nothing verifies, the run is inconclusive and nothing is guessed.",
    "",
    "## Verification",
    "",
    "- Each quote must appear verbatim in the receipt it cites.",
    "- Every number in a claim must appear in a verified quote.",
    "- A named suspect deploy must be quoted.",
    "- Verified quotes must come from at least two different tools.",
    `- Evidence weight: ${SCORE_RULE}. It counts evidence; it is not a probability.`,
    "",
    "## Tools the investigator can call",
    "",
    ...tools.map((t) => `- ${t.name}(${t.args}): ${t.description}`),
    "",
    "## Bundled incidents",
    "",
    ...SCENARIOS.map((s) => `- ${s.id}: ${s.title}. ${s.report}`),
    "",
    "## Injectable failures",
    "",
    `Each run can inject any of: ${FAULTS.join(", ")}. They show retries, schema repair, Retry-After backoff, verifier rejection and the guardian blocking a destructive action (approving a blocked action returns 409).`,
    "",
    "## HTTP API",
    "",
    `Base: ${origin}`,
    "",
    "- GET /api/health",
    "- GET /api/config",
    "- GET /api/scenarios",
    "- GET /api/runs/stream?scenario=ID&faults=a,b&pace=0 (Server-Sent Events)",
    '- POST /api/runs/stream with {"scenario", "faults", "pace"} (Server-Sent Events)',
    '- POST /api/runs with {"scenario", "faults"}: all events plus the report',
    "- POST /api/runs/custom and /api/runs/custom/stream: a pasted incident (title, report, logs, metrics, deployNotes, runbook)",
    "- GET /api/runs: runs created by this client (x-ledgerline-client header, stored only as a hash)",
    "- GET /api/runs/:runId: the stored run with receipts and the re-verified audit chain",
    '- POST /api/runs/:runId/actions/:actionId/decision with {"decision": "approved" | "rejected", "operator", "note"}',
    "",
    "Run endpoints accept bring-your-own-key headers for any OpenAI-compatible endpoint; the key stays in memory for the request and is redacted from every event.",
    "",
    "## MCP",
    "",
    `POST ${origin}/mcp speaks MCP Streamable HTTP. Tools:`,
    "",
    ...MCP_TOOLS.map((t) => `- ${t.name}: ${t.description}`),
    "",
    "## Input limits for pasted incidents",
    "",
    `Body ${L.bodyBytes / 1024} KB, title ${L.titleMin} to ${L.titleMax} characters, report ${L.reportMin} to ${L.reportMax} characters, logs ${L.logsBytes / 1024} KB (${L.logLines} lines, ${L.lineChars} characters each), metrics ${L.metricsBytes / 1024} KB, deploy notes ${L.deployNotesBytes / 1024} KB, runbook ${L.runbookBytes / 1024} KB. Instruction-like lines are quarantined before any agent sees them.`,
    "",
    "## Storage",
    "",
    "Runs are kept for 24 hours: in a bounded in-memory store (200 runs) by default, or in Workers KV when a RUNS namespace is bound. Run ids are 128-bit random capability tokens.",
    "",
    "## Source",
    "",
    `${REPO_URL} (MIT). Author: ${AUTHOR}.`,
    "",
  ].join("\n");
}

export function registerDiscovery(app: Hono, version: string): void {
  app.get("/robots.txt", (c) => text(c, robotsTxt(originOf(c))));
  app.get("/sitemap.xml", (c) => text(c, sitemapXml(originOf(c), version), "application/xml; charset=utf-8"));
  app.get("/llms.txt", (c) => text(c, llmsTxt(originOf(c), version), "text/markdown; charset=utf-8"));
  app.get("/llms-full.txt", (c) => text(c, llmsFullTxt(originOf(c), version), "text/markdown; charset=utf-8"));
}

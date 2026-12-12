import type { Context, Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import { CustomIncidentSchema } from "../core/ingest";
import { checkQuote, type QuoteSource, receiptId } from "../core/receipts";
import { SCENARIOS } from "../core/scenarios";
import { FAULTS, type Fault, type IngestSummary, type Report, type RunEvent, type ToolArgs } from "../core/types";
import { MIN_DISTINCT_TOOLS, MIN_VERIFIED_QUOTES, verifyHypothesis } from "../core/verifier";

/**
 * Model Context Protocol over Streamable HTTP, stateless: one JSON-RPC message per POST,
 * no session ids (so any Workers isolate can answer any request), GET and DELETE answer 405.
 * Long triage runs stream notifications/progress over SSE when the client sends a
 * progressToken and accepts text/event-stream.
 */

export const MCP_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"] as const;
const LATEST = MCP_PROTOCOL_VERSIONS[0];

const RPC = { parse: -32700, invalidRequest: -32600, methodNotFound: -32601, invalidParams: -32602, internal: -32603 } as const;

type Id = string | number;
interface RpcRequest {
  jsonrpc: "2.0";
  id?: Id | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface TriageInput {
  scenarioId?: string;
  incident?: z.infer<typeof McpIncidentSchema>;
  faults: Fault[];
}

export type TriageOutcome =
  | { ok: true; runId: string; report: Report | null; error: string | null; ingest?: IngestSummary }
  | { ok: false; error: string };

export interface McpDeps {
  version: string;
  /** Runs the full pipeline with the same admission, reasoner, redaction and persistence as the HTTP API. */
  triage(c: Context, input: TriageInput, onEvent?: (e: RunEvent) => Promise<void>): Promise<TriageOutcome>;
  allowedOrigins(c: Context): string[];
}

// ---------- tool schemas ----------

const McpIncidentSchema = CustomIncidentSchema.omit({ faults: true }).strict();

const TriageSchema = z
  .object({
    scenarioId: z.string().min(1).max(80).optional(),
    incident: McpIncidentSchema.optional(),
    faults: z.array(z.enum(FAULTS)).max(FAULTS.length).default([]),
  })
  .strict()
  .refine((v) => !!v.scenarioId !== !!v.incident, "provide exactly one of scenarioId or incident");

const VerifySchema = z
  .object({
    claim: z.string().min(10).max(600),
    citations: z.array(z.object({ receiptId: z.string().min(1).max(64), quote: z.string().min(1).max(500) }).strict()).min(1).max(8),
    receipts: z
      .array(
        z
          .object({
            id: z.string().min(1).max(64).optional(),
            tool: z.string().min(1).max(64),
            output: z.string().max(64 * 1024),
            args: z.record(z.string(), z.union([z.string().max(500), z.number()])).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(50)
      .refine((rs) => rs.reduce((n, r) => n + r.output.length, 0) <= 256 * 1024, "receipt outputs must total at most 256 KB"),
    suspectDeployId: z.string().min(1).max(40).optional(),
    final: z.boolean().default(true),
  })
  .strict();

const str = (description: string, extra: Record<string, unknown> = {}) => ({ type: "string", description, ...extra });
const incidentJsonSchema = {
  type: "object",
  description: "A pasted incident. Logs need timestamps on at least one line (or pass startedAt).",
  properties: {
    title: str("Short incident title", { minLength: 3, maxLength: 200 }),
    report: str("What a human would post in the incident channel", { minLength: 20, maxLength: 4000 }),
    service: str("Affected service name, if known", { maxLength: 80 }),
    logs: str("Raw log lines: plain text, logfmt or JSON lines; stack traces are folded into their error", { maxLength: 49152 }),
    metrics: str("CSV (timestamp,metric,value[,unit][,service]), '<ts> <name> <value>' lines, or a JSON array"),
    deployNotes: str("Deploy history, one per line with a timestamp, followed by '+ KEY=VALUE' / '- KEY=VALUE' config diff lines"),
    runbook: str("On-call runbook text for the service"),
    startedAt: str("ISO 8601 incident start; defaults to the first ERROR line", { format: "date-time" }),
  },
  required: ["title", "report", "logs"],
  additionalProperties: false,
};
const actionJsonSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    kind: { type: "string" },
    target: { type: "string" },
    detail: { type: "string" },
    decision: { type: "string", enum: ["auto", "needs_approval", "blocked"] },
    state: { type: "string" },
    risk: { type: "string" },
    reasons: { type: "array", items: { type: "string" } },
  },
};

export const MCP_TOOLS = [
  {
    name: "list_incident_scenarios",
    title: "List incident scenarios",
    description: "Lists the bundled incident scenarios and the failure modes that can be injected into a triage run.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    outputSchema: {
      type: "object",
      properties: {
        scenarios: { type: "array", items: { type: "object", properties: { id: { type: "string" }, title: { type: "string" }, report: { type: "string" }, startedAt: { type: "string" } } } },
        faults: { type: "array", items: { type: "string" } },
      },
      required: ["scenarios", "faults"],
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "triage_incident",
    title: "Triage an incident",
    description:
      "Runs Ledgerline's seven agent pipeline on a bundled scenario or a pasted incident. Every finding is checked against content-hashed tool receipts by a deterministic verifier, and every proposed action is gated by a policy engine. Returns only verified findings with their receipt citations, the policy decision per action, and a run id that can be opened in the Ledgerline UI or approved over HTTP.",
    inputSchema: {
      type: "object",
      properties: {
        scenarioId: { type: "string", enum: SCENARIOS.map((s) => s.id), description: "A bundled scenario id. Use list_incident_scenarios to see them." },
        incident: incidentJsonSchema,
        faults: { type: "array", items: { type: "string", enum: [...FAULTS] }, description: "Optional failure modes to inject, to watch the pipeline recover or refuse." },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" },
        uiPath: { type: "string" },
        status: { type: "string" },
        mode: { type: "string" },
        model: { type: "string" },
        service: { type: "string" },
        rootCause: { type: ["object", "null"] },
        otherFindings: { type: "array" },
        rejected: { type: "array" },
        actions: { type: "array", items: actionJsonSchema },
        ledgerRoot: { type: "string" },
        receipts: { type: "array" },
        ingest: { type: "object" },
      },
      required: ["runId", "status", "actions", "ledgerRoot", "receipts"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "verify_claim_against_receipts",
    title: "Verify a claim against receipts",
    description:
      "Ledgerline's deterministic, non-LLM verifier as a service. Pass a claim, the receipts (tool outputs) you collected and the citations you are relying on. Each quote must appear verbatim in the cited receipt, every number in the claim must appear in a verified quote, a named suspect deploy must be quoted, and verified quotes must come from at least two different tools.",
    inputSchema: {
      type: "object",
      properties: {
        claim: str("The claim to check", { minLength: 10, maxLength: 600 }),
        citations: {
          type: "array",
          minItems: 1,
          maxItems: 8,
          items: { type: "object", properties: { receiptId: str("Receipt id: your own id or the canonical r_ id returned by this tool"), quote: str("Verbatim text from that receipt") }, required: ["receiptId", "quote"], additionalProperties: false },
        },
        receipts: {
          type: "array",
          minItems: 1,
          maxItems: 50,
          items: {
            type: "object",
            properties: { id: str("Your id for this receipt (optional)"), tool: str("Name of the tool that produced it, e.g. datadog_logs"), output: str("The tool output text"), args: { type: "object", additionalProperties: { type: ["string", "number"] } } },
            required: ["tool", "output"],
            additionalProperties: false,
          },
        },
        suspectDeployId: str("If the claim blames a deploy, its id"),
        final: { type: "boolean", description: "Final round semantics (default true): failed evidence may be dropped if the rest still corroborates the claim." },
      },
      required: ["claim", "citations", "receipts"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["verified", "unsupported", "rejected"] },
        verified: { type: "boolean" },
        score: { type: "number" },
        checks: { type: "array" },
        notes: { type: "array", items: { type: "string" } },
        ungroundedNumbers: { type: "array", items: { type: "string" } },
        receipts: { type: "array" },
        rule: { type: "object" },
        warnings: { type: "array", items: { type: "string" } },
      },
      required: ["status", "verified", "checks", "notes"],
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
] as const;

/** Zod schemas behind each tool, exported so a test can prove they match the JSON Schemas above. */
export const MCP_ZOD = { triage_incident: TriageSchema, verify_claim_against_receipts: VerifySchema, incident: McpIncidentSchema } as const;

// ---------- tool implementations ----------

type ToolResult = { content: { type: "text"; text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean };

const ok = (data: Record<string, unknown>): ToolResult => ({ content: [{ type: "text", text: JSON.stringify(data, null, 2) }], structuredContent: data });
const toolError = (message: string, details?: unknown): ToolResult => ({ content: [{ type: "text", text: details ? `${message}\n${JSON.stringify(details, null, 2)}` : message }], isError: true });
const issues = (e: z.ZodError) => e.issues.slice(0, 10).map((i) => ({ path: i.path.join(".") || "(root)", message: i.message }));

function listScenarios(): ToolResult {
  return ok({ scenarios: SCENARIOS.map((s) => ({ id: s.id, title: s.title, report: s.report, startedAt: s.startedAt })), faults: [...FAULTS] });
}

export function triageSummary(runId: string, report: Report, ingest?: IngestSummary): Record<string, unknown> {
  return {
    runId,
    uiPath: `/?run=${runId}`,
    status: report.status,
    mode: report.mode,
    model: report.model,
    service: report.service,
    rootCause: report.rootCause,
    otherFindings: report.otherFindings,
    rejected: report.rejected.map((r) => ({ id: r.id, round: r.round, status: r.status, claim: r.claim, reasons: r.reasons })),
    actions: report.actions.map((a) => ({ id: a.id, kind: a.action.kind, target: a.action.target, detail: a.action.detail, decision: a.policy.decision, state: a.approval.state, risk: a.policy.risk, reasons: a.policy.reasons })),
    ledgerRoot: report.ledgerRoot,
    receipts: report.receipts,
    ...(ingest ? { ingest } : {}),
  };
}

/** Receipts supplied by an external agent, hashed with the same content-addressing rule as the run ledger. */
class SuppliedLedger implements QuoteSource<string> {
  private readonly byId = new Map<string, { tool: string; output: string }>();
  readonly table: { suppliedId: string | null; id: string; tool: string }[] = [];
  readonly warnings: string[] = [];

  async add(r: { id?: string | undefined; tool: string; output: string; args?: ToolArgs | undefined }): Promise<void> {
    const id = await receiptId(r.tool, r.args ?? {}, r.output);
    const entry = { tool: r.tool, output: r.output };
    this.byId.set(id, entry);
    if (r.id && r.id !== id) {
      if (this.byId.has(r.id) && this.byId.get(r.id) !== entry) this.warnings.push(`receipt id ${r.id} was supplied twice; the later receipt wins`);
      this.byId.set(r.id, entry);
    }
    this.table.push({ suppliedId: r.id ?? null, id, tool: r.tool });
  }

  canonical(id: string): string | undefined {
    if (this.table.some((t) => t.id === id)) return id;
    return this.table.find((t) => t.suppliedId === id)?.id;
  }

  verifyQuote(id: string, quote: string) {
    return checkQuote(this.byId.get(id), quote);
  }
}

async function verifyClaim(args: unknown): Promise<ToolResult> {
  const input = VerifySchema.safeParse(args);
  if (!input.success) return toolError("invalid arguments for verify_claim_against_receipts", issues(input.error));
  const v = input.data;
  const ledger = new SuppliedLedger();
  for (const r of v.receipts) await ledger.add(r);
  const result = verifyHypothesis(
    { id: "claim", category: "unknown", claim: v.claim, evidence: v.citations, ...(v.suspectDeployId ? { suspectDeployId: v.suspectDeployId } : {}) },
    ledger,
    { final: v.final },
  );
  return ok({
    status: result.status,
    verified: result.status === "verified",
    score: result.score,
    checks: result.checks.map((c) => ({ ...c, canonicalId: ledger.canonical(c.receiptId) ?? null })),
    notes: result.notes,
    ungroundedNumbers: result.ungrounded,
    receipts: ledger.table,
    rule: { minVerifiedQuotes: MIN_VERIFIED_QUOTES, minDistinctTools: MIN_DISTINCT_TOOLS, numbersMustBeQuoted: true, quotesMustBeVerbatim: true },
    warnings: ledger.warnings,
  });
}

// ---------- transport ----------

const rpcResult = (id: Id, result: unknown) => ({ jsonrpc: "2.0" as const, id, result });
const rpcError = (id: Id | null, code: number, message: string, data?: unknown) => ({ jsonrpc: "2.0" as const, id, error: { code, message, ...(data !== undefined ? { data } : {}) } });

function originAllowed(c: Context, extra: string[]): boolean {
  const origin = c.req.header("origin");
  if (!origin) return true;
  try {
    const o = new URL(origin);
    if (o.host === new URL(c.req.url).host) return true;
    return extra.includes(o.origin);
  } catch {
    return false;
  }
}

export function registerMcp(app: Hono, deps: McpDeps): void {
  const notAllowed = (c: Context) => c.json({ error: "this MCP endpoint is stateless and only accepts POST" }, 405, { allow: "POST" });
  app.get("/mcp", notAllowed);
  app.delete("/mcp", notAllowed);

  app.post("/mcp", async (c) => {
    if (!originAllowed(c, deps.allowedOrigins(c))) return c.json(rpcError(null, RPC.invalidRequest, "origin not allowed"), 403);
    const version = c.req.header("mcp-protocol-version");
    let msg: unknown;
    try {
      msg = await c.req.json();
    } catch {
      return c.json(rpcError(null, RPC.parse, "parse error: body must be a JSON-RPC message"), 400);
    }
    if (Array.isArray(msg)) return c.json(rpcError(null, RPC.invalidRequest, "batch requests are not supported"), 400);
    const m = msg as Partial<RpcRequest> & { result?: unknown; error?: unknown };
    if (!m || typeof m !== "object" || m.jsonrpc !== "2.0") return c.json(rpcError(null, RPC.invalidRequest, "invalid request: jsonrpc must be \"2.0\""), 400);
    if (typeof m.method !== "string") {
      // A response or error sent by the client: nothing to answer.
      if ("result" in m || "error" in m) return c.body(null, 202);
      return c.json(rpcError(null, RPC.invalidRequest, "invalid request: method is required"), 400);
    }
    const isNotification = m.id === undefined || m.id === null;
    if (isNotification) return c.body(null, 202);
    const id = m.id as Id;
    if (typeof id !== "string" && typeof id !== "number") return c.json(rpcError(null, RPC.invalidRequest, "invalid request: id must be a string or number"), 400);
    if (m.method !== "initialize" && version && !(MCP_PROTOCOL_VERSIONS as readonly string[]).includes(version)) {
      return c.json(rpcError(id, RPC.invalidRequest, `unsupported MCP-Protocol-Version ${version.slice(0, 20)}; supported: ${MCP_PROTOCOL_VERSIONS.join(", ")}`), 400);
    }
    const params = (m.params ?? {}) as Record<string, unknown>;

    switch (m.method) {
      case "initialize": {
        const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : LATEST;
        const protocolVersion = (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(requested) ? requested : LATEST;
        return c.json(
          rpcResult(id, {
            protocolVersion,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: "ledgerline", title: "Ledgerline", version: deps.version },
            instructions:
              "Ledgerline triages production incidents with seven agents and only reports claims that quote content-hashed tool receipts. Use triage_incident on a scenarioId or a pasted incident, and verify_claim_against_receipts to check your own claims against your own tool outputs.",
          }),
        );
      }
      case "ping":
        return c.json(rpcResult(id, {}));
      case "tools/list":
        return c.json(rpcResult(id, { tools: MCP_TOOLS }));
      case "tools/call": {
        const name = params.name;
        const args = params.arguments ?? {};
        if (name === "list_incident_scenarios") return c.json(rpcResult(id, listScenarios()));
        if (name === "verify_claim_against_receipts") return c.json(rpcResult(id, await verifyClaim(args)));
        if (name !== "triage_incident") return c.json(rpcError(id, RPC.invalidParams, `unknown tool ${String(name).slice(0, 60)}`));
        const input = TriageSchema.safeParse(args);
        if (!input.success) return c.json(rpcResult(id, toolError("invalid arguments for triage_incident", issues(input.error))));
        const triageInput: TriageInput = { faults: input.data.faults, ...(input.data.scenarioId ? { scenarioId: input.data.scenarioId } : {}), ...(input.data.incident ? { incident: input.data.incident } : {}) };
        const finish = (out: TriageOutcome): ToolResult => {
          if (!out.ok) return toolError(out.error);
          if (!out.report) return toolError(`run ${out.runId} failed: ${out.error ?? "unknown error"}`);
          return ok(triageSummary(out.runId, out.report, out.ingest));
        };
        const meta = (params._meta ?? {}) as { progressToken?: unknown };
        const token = meta.progressToken;
        const wantsStream = (typeof token === "string" || typeof token === "number") && (c.req.header("accept") ?? "").includes("text/event-stream");
        if (!wantsStream) return c.json(rpcResult(id, finish(await deps.triage(c, triageInput))));
        return streamSSE(c, async (stream) => {
          let progress = 0;
          const out = await deps.triage(c, triageInput, async (e) => {
            if (e.type !== "agent.started") return;
            progress++;
            await stream.writeSSE({ data: JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: token, progress, message: `${e.agent}: ${e.note}` } }) });
          });
          await stream.writeSSE({ data: JSON.stringify(rpcResult(id, finish(out))) });
        });
      }
      default:
        return c.json(rpcError(id, RPC.methodNotFound, `method not found: ${m.method.slice(0, 60)}`));
    }
  });
}

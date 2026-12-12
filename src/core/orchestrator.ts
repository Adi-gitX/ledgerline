import type { z } from "zod";
import { FaultInjectingReasoner } from "./faults";
import { scanForInjection } from "./guards";
import { sha256Hex } from "./hash";
import { evaluateAction } from "./policy";
import { compactReceipts, ledgerRoot, ReceiptLedger } from "./receipts";
import { buildReport, toFinding } from "./report";
import {
  CircuitBreaker,
  defaultSleep,
  errorMessage,
  mapLimit,
  RateLimitError,
  retry,
  seededRandom,
  type Sleep,
  TimeoutError,
  TokenBucket,
  TransientError,
  withTimeout,
} from "./resilience";
import { type Scenario, serviceCatalog } from "./scenarios";
import { SYSTEM_PROMPTS, type HypothesizeInput, type InvestigateInput, type PlanInput, type RemediateInput } from "./tasks";
import { toolCatalog, toolKey, TOOLS } from "./tools";
import {
  type Action,
  type AgentName,
  type ActionState,
  type Fault,
  HypothesesSchema,
  type IngestSummary,
  InvestigateSchema,
  PlanSchema,
  type ProposedAction,
  type Reasoner,
  type Receipt,
  type RejectedClaim,
  RemediationSchema,
  type Report,
  type RunEvent,
  type RunEventBody,
  type RunStats,
  type TaskName,
  type ToolCall,
  type VerificationResult,
} from "./types";
import { verifyHypothesis } from "./verifier";

export interface RunOptions {
  scenario: Scenario;
  reasoner: Reasoner;
  faults?: readonly Fault[];
  runId?: string;
  /** Delay between agent steps so a human can follow the trace. 0 in tests and API calls. */
  pacingMs?: number;
  toolTimeoutMs?: number;
  modelTimeoutMs?: number;
  maxToolCalls?: number;
  maxRounds?: number;
  toolConcurrency?: number;
  seed?: number;
  /** Set for pasted incidents: emitted right after run.started so the trace shows what ingestion inferred. */
  ingest?: IngestSummary;
  onEvent?: (e: RunEvent) => void | Promise<void>;
  signal?: AbortSignal;
  sleep?: Sleep;
}

export interface RunResult {
  runId: string;
  events: RunEvent[];
  report: Report | null;
  error: string | null;
}

const MAX_REPAIRS = 2;

export class AbortedError extends Error {
  override name = "AbortedError";
}

export function parseJsonLoose(raw: string): { ok: true; value: unknown } | { ok: false; error: string } {
  let s = raw.trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(s);
  if (fence) s = fence[1] as string;
  const start = s.indexOf("{");
  const end = s.lastIndexOf("}");
  if (start === -1 || end <= start) return { ok: false, error: "no JSON object found" };
  try {
    return { ok: true, value: JSON.parse(s.slice(start, end + 1)) };
  } catch (e) {
    return { ok: false, error: errorMessage(e) };
  }
}

function formatIssues(error: z.ZodError): string {
  return error.issues
    .slice(0, 6)
    .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
    .join("; ");
}

const INITIAL_STATE: Record<ProposedAction["policy"]["decision"], ActionState> = {
  auto: "auto",
  needs_approval: "pending_approval",
  blocked: "blocked",
};

/** Deterministic: the same proposal at the same position always gets the same id, so traces stay diffable. */
async function actionId(index: number, a: Action): Promise<string> {
  const hash = await sha256Hex(`${index}\n${a.kind}\n${a.target}\n${a.detail}\n${a.hypothesisId}`);
  return `act_${hash.slice(0, 10)}`;
}

export function runIncident(o: RunOptions): Promise<RunResult> {
  return new IncidentRun(o).execute();
}

class IncidentRun {
  private readonly events: RunEvent[] = [];
  private seq = 0;
  private readonly started = Date.now();
  private readonly ledger = new ReceiptLedger();
  private readonly cache = new Map<string, Receipt>();
  private readonly executed = new Set<string>();
  private readonly toolState: Record<string, boolean> = {};
  private callCounter = 0;
  private readonly stats: RunStats = {
    toolCalls: 0,
    cachedToolCalls: 0,
    toolRetries: 0,
    toolErrors: 0,
    modelCalls: 0,
    modelRetries: 0,
    modelRepairs: 0,
    rounds: 0,
    quarantinedLines: 0,
    durationMs: 0,
  };
  private readonly faults: Set<Fault>;
  private readonly reasoner: Reasoner;
  private readonly breaker = new CircuitBreaker(4, 10_000);
  private readonly bucket = new TokenBucket(8, 4);
  private readonly random: () => number;
  private readonly sleep: Sleep;
  private readonly runId: string;
  private readonly rejected: RejectedClaim[] = [];
  private readonly cfg: Required<Pick<RunOptions, "pacingMs" | "toolTimeoutMs" | "modelTimeoutMs" | "maxToolCalls" | "maxRounds" | "toolConcurrency">>;

  constructor(private readonly o: RunOptions) {
    this.faults = new Set(o.faults ?? []);
    this.reasoner = this.faults.size ? new FaultInjectingReasoner(o.reasoner, this.faults) : o.reasoner;
    this.random = seededRandom(o.seed ?? 7);
    this.sleep = o.sleep ?? defaultSleep;
    this.runId = o.runId ?? `run_${crypto.randomUUID().slice(0, 8)}`;
    this.cfg = {
      pacingMs: o.pacingMs ?? 0,
      toolTimeoutMs: o.toolTimeoutMs ?? 1500,
      modelTimeoutMs: o.modelTimeoutMs ?? 45_000,
      maxToolCalls: o.maxToolCalls ?? 24,
      maxRounds: o.maxRounds ?? 2,
      toolConcurrency: o.toolConcurrency ?? 3,
    };
  }

  private async emit(body: RunEventBody): Promise<void> {
    const event = { ...body, seq: ++this.seq, t: Date.now() - this.started } as RunEvent;
    this.events.push(event);
    await this.o.onEvent?.(event);
  }

  private checkAbort(): void {
    if (this.o.signal?.aborted) throw new AbortedError("run aborted by client");
  }

  private async agent(agent: AgentName, note: string, round?: number): Promise<void> {
    this.checkAbort();
    await this.emit(round === undefined ? { type: "agent.started", agent, note } : { type: "agent.started", agent, note, round });
    if (this.cfg.pacingMs > 0) await this.sleep(this.cfg.pacingMs);
  }

  /** Structured model call: rate limit, timeout, retry with backoff, circuit breaker, then schema validation with repair. */
  private async model<S extends z.ZodTypeAny>(agent: AgentName, task: TaskName, input: unknown, schema: S): Promise<z.infer<S>> {
    let feedback: string | undefined;
    for (let attempt = 0; attempt <= MAX_REPAIRS; attempt++) {
      this.checkAbort();
      await this.bucket.take(this.sleep);
      const req = feedback === undefined ? { task, system: SYSTEM_PROMPTS[task], input, attempt } : { task, system: SYSTEM_PROMPTS[task], input, attempt, feedback };
      const raw = await retry(
        () =>
          this.breaker.exec(() => {
            this.stats.modelCalls++;
            return withTimeout((signal) => this.reasoner.generate(req, signal), this.cfg.modelTimeoutMs, `${agent}.${task}`);
          }),
        {
          retries: 3,
          baseMs: 250,
          maxMs: 4000,
          random: this.random,
          sleep: this.sleep,
          isRetryable: (e) => e instanceof RateLimitError || e instanceof TransientError || e instanceof TimeoutError,
          onRetry: async (e, n, delayMs) => {
            this.stats.modelRetries++;
            await this.emit({ type: "retry", scope: "model", label: `${agent}.${task}`, attempt: n, delayMs, error: errorMessage(e) });
          },
        },
      );
      const parsed = parseJsonLoose(raw);
      if (parsed.ok) {
        const result = schema.safeParse(parsed.value);
        if (result.success) return result.data as z.infer<S>;
        feedback = `Output failed schema validation: ${formatIssues(result.error)}`;
      } else {
        feedback = `Output was not valid JSON (${parsed.error}). Return exactly one JSON object.`;
      }
      if (attempt < MAX_REPAIRS) {
        this.stats.modelRepairs++;
        await this.emit({ type: "model.repair", agent, task, attempt: attempt + 1, feedback });
      }
    }
    throw new Error(`${agent} could not produce valid ${task} output after ${MAX_REPAIRS + 1} attempts: ${feedback}`);
  }

  /**
   * Tool execution happens in three phases so runs stay reproducible:
   * 1. prepare, in call order: emit tool.call, check cache, validate args, charge the budget
   * 2. execute, in parallel with bounded concurrency: timeout + retry per call
   * 3. commit, in call order: injection scan, ledger append, emit tool.result
   */
  private async executeCalls(agent: AgentName, calls: ToolCall[]): Promise<void> {
    type Prepared = { call: ToolCall; callId: string; key: string; duplicate: boolean; args?: unknown };
    const prepared: Prepared[] = [];
    const waveKeys = new Set<string>();
    for (const call of calls) {
      const callId = `c${++this.callCounter}`;
      const key = toolKey(call);
      this.executed.add(key);
      await this.emit({ type: "tool.call", agent, callId, tool: call.tool, args: call.args, why: call.why });
      if (this.cache.has(key) || waveKeys.has(key)) {
        prepared.push({ call, callId, key, duplicate: true });
        continue;
      }
      if (this.stats.toolCalls >= this.cfg.maxToolCalls) {
        await this.toolError(agent, callId, call, `tool budget of ${this.cfg.maxToolCalls} calls exhausted`);
        continue;
      }
      const args = TOOLS[call.tool].args.safeParse(call.args);
      if (!args.success) {
        await this.toolError(agent, callId, call, `invalid arguments: ${formatIssues(args.error)}`);
        continue;
      }
      this.stats.toolCalls++;
      waveKeys.add(key);
      prepared.push({ call, callId, key, duplicate: false, args: args.data });
    }

    type Outcome = { ok: true; raw: string; attempts: number; durationMs: number; startT: number } | { ok: false; error: string };
    const outcomes = await mapLimit(prepared, this.cfg.toolConcurrency, async (p): Promise<Outcome | null> => {
      if (p.duplicate) return null;
      const spec = TOOLS[p.call.tool];
      const t0 = Date.now();
      let attempts = 0;
      try {
        const raw = await retry(
          (attempt) => {
            attempts = attempt + 1;
            return withTimeout(
              (signal) => spec.run(p.args, { scenario: this.o.scenario, faults: this.faults, state: this.toolState, attempt, signal }),
              this.cfg.toolTimeoutMs,
              p.call.tool,
            );
          },
          {
            retries: 2,
            baseMs: 100,
            maxMs: 1000,
            random: this.random,
            sleep: this.sleep,
            isRetryable: (e) => e instanceof TimeoutError || e instanceof TransientError,
            onRetry: async (e, n, delayMs) => {
              this.stats.toolRetries++;
              await this.emit({ type: "retry", scope: "tool", label: p.call.tool, attempt: n, delayMs, error: errorMessage(e) });
            },
          },
        );
        return { ok: true, raw, attempts, durationMs: Date.now() - t0, startT: t0 - this.started };
      } catch (e) {
        return { ok: false, error: errorMessage(e) };
      }
    });

    for (let i = 0; i < prepared.length; i++) {
      const p = prepared[i] as Prepared;
      const outcome = outcomes[i];
      if (p.duplicate || !outcome) {
        const cached = this.cache.get(p.key);
        if (!cached) {
          await this.toolError(agent, p.callId, p.call, "duplicate of a call that failed");
          continue;
        }
        this.stats.cachedToolCalls++;
        await this.emit({ type: "tool.result", agent, callId: p.callId, tool: p.call.tool, receiptId: cached.id, output: cached.output, lines: cached.output.split("\n").length, durationMs: 0, attempts: 0, quarantined: cached.quarantined, cached: true });
        continue;
      }
      if (!outcome.ok) {
        await this.toolError(agent, p.callId, p.call, outcome.error, true);
        continue;
      }
      const scan = scanForInjection(outcome.raw);
      const receipt = await this.ledger.add({
        tool: p.call.tool,
        args: p.call.args,
        output: scan.clean,
        quarantined: scan.quarantined.length,
        durationMs: outcome.durationMs,
        attempts: outcome.attempts,
        agent,
      });
      if (scan.quarantined.length) {
        this.stats.quarantinedLines += scan.quarantined.length;
        await this.emit({ type: "guard.quarantine", receiptId: receipt.id, tool: p.call.tool, lines: scan.quarantined.map((l) => l.slice(0, 240)) });
      }
      this.cache.set(p.key, receipt);
      await this.emit({
        type: "tool.result",
        agent,
        callId: p.callId,
        tool: p.call.tool,
        receiptId: receipt.id,
        output: receipt.output,
        lines: receipt.output.split("\n").length,
        durationMs: receipt.durationMs,
        startT: outcome.startT,
        attempts: outcome.attempts,
        quarantined: receipt.quarantined,
        cached: false,
      });
    }
  }

  /** spent: the call executed and used a slot of the tool budget before failing. */
  private async toolError(agent: AgentName, callId: string, call: ToolCall, error: string, spent = false): Promise<void> {
    this.stats.toolErrors++;
    await this.emit({ type: "tool.error", agent, callId, tool: call.tool, error, spent });
  }

  private compact() {
    return compactReceipts(this.ledger.all());
  }

  private async analyze(service: string): Promise<VerificationResult[]> {
    const { scenario } = this.o;
    let feedback: string[] = [];
    for (let round = 1; round <= this.cfg.maxRounds; round++) {
      this.stats.rounds = round;
      await this.agent("analyst", round === 1 ? "Proposing root cause hypotheses with cited evidence" : "Revising hypotheses using verifier feedback", round);
      const input: HypothesizeInput = { incident: { title: scenario.title, report: scenario.report }, service, receipts: this.compact(), round, criticFeedback: feedback };
      const out = await this.model("analyst", "hypothesize", input, HypothesesSchema);
      await this.emit({ type: "agent.output", agent: "analyst", summary: `${out.hypotheses.length} hypotheses proposed`, data: out });
      const fresh = out.followUps.filter((c) => !this.executed.has(toolKey(c)));
      if (fresh.length) {
        await this.agent("investigator", `Analyst asked for ${fresh.length} follow-up calls`, round);
        await this.executeCalls("investigator", fresh);
      }
      const final = round === this.cfg.maxRounds;
      await this.agent("verifier", `Checking ${out.hypotheses.length} hypotheses against the receipt ledger`, round);
      const results = out.hypotheses.map((h) => verifyHypothesis(h, this.ledger, { final }));
      for (const r of results) {
        await this.emit({ type: "verify.result", round, hypothesisId: r.hypothesis.id, claim: r.hypothesis.claim, status: r.status, checks: r.checks, notes: r.notes, score: r.score });
      }
      const failing = results.filter((r) => r.status === "rejected");
      for (const r of failing) this.rejected.push({ id: r.hypothesis.id, round, claim: r.hypothesis.claim, status: r.status, reasons: r.notes });
      if (!failing.length || final) {
        for (const r of results.filter((x) => x.status === "unsupported")) {
          this.rejected.push({ id: r.hypothesis.id, round, claim: r.hypothesis.claim, status: r.status, reasons: r.notes });
        }
        const verified = results.filter((r) => r.status === "verified").length;
        await this.emit({ type: "agent.output", agent: "verifier", summary: `${verified} of ${results.length} hypotheses verified`, data: { round, verified } });
        return results;
      }
      feedback = failing.flatMap((r) => r.notes.map((n) => `${r.hypothesis.id}: ${n}`));
      await this.emit({ type: "agent.output", agent: "verifier", summary: `${failing.length} hypotheses rejected, sending feedback to the analyst`, data: { round, feedback } });
    }
    return [];
  }

  async execute(): Promise<RunResult> {
    const { scenario } = this.o;
    try {
      await this.emit({ type: "run.started", runId: this.runId, mode: this.reasoner.mode, model: this.reasoner.model, scenarioId: scenario.id, title: scenario.title, faults: [...this.faults], toolBudget: this.cfg.maxToolCalls });
      if (this.o.ingest) {
        await this.emit({ type: "ingest.summary", summary: this.o.ingest });
        for (const q of this.o.ingest.quarantined) await this.emit({ type: "guard.input_quarantine", field: q.field, lines: q.lines });
      }

      await this.agent("planner", "Reading the incident report and choosing the first tool calls");
      const planInput: PlanInput = { incident: { title: scenario.title, report: scenario.report }, services: serviceCatalog(scenario), tools: toolCatalog() };
      const plan = await this.model("planner", "plan", planInput, PlanSchema);
      await this.emit({ type: "agent.output", agent: "planner", summary: `Service ${plan.service}, ${plan.calls.length} tool calls planned`, data: plan });

      await this.agent("investigator", `Running ${plan.calls.length} planned tool calls, up to ${this.cfg.toolConcurrency} in parallel`);
      await this.executeCalls("investigator", plan.calls);
      for (let wave = 1; wave <= 2; wave++) {
        const input: InvestigateInput = { service: plan.service, receipts: this.compact(), executed: [...this.executed] };
        const next = await this.model("investigator", "investigate", input, InvestigateSchema);
        const fresh = next.calls.filter((c) => !this.executed.has(toolKey(c)));
        await this.emit({ type: "agent.output", agent: "investigator", summary: fresh.length ? `Wave ${wave}: ${fresh.length} follow-up calls` : "Nothing new worth collecting", data: next });
        if (!fresh.length) break;
        await this.executeCalls("investigator", fresh);
      }

      const results = await this.analyze(plan.service);
      const findings = results
        .filter((r) => r.status === "verified")
        .sort((a, b) => b.score - a.score)
        .map(toFinding);

      let actions: Action[];
      if (findings.length) {
        await this.agent("remediator", "Proposing remediation for the verified findings");
        const input: RemediateInput = { service: plan.service, findings, receipts: this.compact() };
        actions = (await this.model("remediator", "remediate", input, RemediationSchema)).actions;
        await this.emit({ type: "agent.output", agent: "remediator", summary: `${actions.length} actions proposed`, data: actions });
      } else {
        await this.agent("remediator", "Nothing verified, so no automated remediation");
        actions = [{ kind: "page_oncall", target: `${plan.service}-oncall`, detail: "No claim survived verification; escalating with the receipt ledger attached.", rationale: "Inconclusive automated triage", hypothesisId: "none" }];
        await this.emit({ type: "agent.output", agent: "remediator", summary: "Escalating to a human", data: actions });
      }

      await this.agent("guardian", `Evaluating ${actions.length} actions against policy`);
      const knownDeploys = new Set(this.ledger.all().filter((r) => r.tool === "get_deploys").flatMap((r) => r.output.match(/\bd-\d+\b/g) ?? []));
      const ctx = { knownDeploys, verifiedFindings: new Set(findings.map((f) => f.id)), maxReplicas: 10 };
      const proposed: ProposedAction[] = [];
      for (const [index, action] of actions.entries()) {
        const policy = evaluateAction(action, ctx);
        const id = await actionId(index, action);
        proposed.push({ id, action, policy, approval: { state: INITIAL_STATE[policy.decision] } });
        await this.emit({ type: "policy.decision", actionId: id, action, decision: policy.decision, risk: policy.risk, reasons: policy.reasons });
      }

      await this.agent("reporter", "Assembling the report from verified claims only");
      this.stats.durationMs = Date.now() - this.started;
      const report = buildReport({
        runId: this.runId,
        scenario,
        mode: this.reasoner.mode,
        model: this.reasoner.model,
        service: plan.service,
        findings,
        rejected: this.rejected,
        actions: proposed,
        stats: { ...this.stats },
        receipts: this.ledger.all(),
        ledgerRoot: await ledgerRoot(this.ledger.all().map((r) => r.id)),
      });
      await this.emit({ type: "run.completed", report });
      return { runId: this.runId, events: this.events, report, error: null };
    } catch (e) {
      const error = errorMessage(e);
      await this.emit({ type: "run.failed", error });
      return { runId: this.runId, events: this.events, report: null, error };
    }
  }
}

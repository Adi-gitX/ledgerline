import type { AgentName, EvidenceCheck, IngestSummary, Report, RunEvent, ToolArgs } from "../../src/core/types";

/**
 * The UI's single source of truth for a run. Live SSE streaming and replay of a stored run
 * both feed events through applyEvent, so a replay cannot diverge from what was shown live.
 * DOM-free and unit tested.
 */

export const AGENT_ORDER: AgentName[] = ["planner", "investigator", "analyst", "verifier", "remediator", "guardian", "reporter"];

export type AgentStatus = "idle" | "active" | "done" | "warn" | "failed";
export type EntryKind = "info" | "agent" | "out" | "tool" | "result" | "good" | "warn" | "bad";

/** What a trace row is about, for the trace filters. */
export type EntryCat = "run" | "agent" | "tool" | "verify" | "policy" | "guard";

export interface TraceEntry {
  agent: string;
  kind: EntryKind;
  cat: EntryCat;
  /** Event time in ms since the run started. */
  t?: number;
  title: string;
  /** Receipt this row produced or refers to. */
  receiptId?: string;
  why?: string;
  detail?: { summary: string; content: string };
  checks?: EvidenceCheck[];
  notes?: string[];
  danger?: string[];
  ingest?: IngestSummary;
}

export interface ReceiptView {
  id: string;
  tool: string;
  args: ToolArgs;
  output: string;
  quarantined: number;
  lines: number;
  /** When the receipt was committed, in ms since the run started. */
  t: number;
  durationMs: number;
  attempts: number;
}

/** The verifier's latest verdict on one hypothesis, with the checks behind it. */
export interface VerdictView {
  hypothesisId: string;
  claim: string;
  status: "verified" | "unsupported" | "rejected";
  round: number;
  checks: EvidenceCheck[];
  notes: string[];
  /** The verifier's capped heuristic: 0.25 per corroborating tool plus 0.1 per checked quote. */
  score: number;
}

/** Wall-clock spans for the timeline view, in ms since the run started (the event's t). */
export interface AgentSpan {
  agent: AgentName;
  round?: number;
  start: number;
  end: number | null;
}
export interface ToolSpan {
  tool: string;
  receiptId: string;
  start: number;
  end: number;
  cached: boolean;
  attempts: number;
}
export interface TimelineMark {
  t: number;
  tone: "warn" | "bad";
  label: string;
}
export interface Timeline {
  agents: AgentSpan[];
  tools: ToolSpan[];
  marks: TimelineMark[];
  /** Latest event time seen; the full run length once it has finished. */
  elapsed: number;
}

export interface Counters {
  tools: number;
  cached: number;
  retries: number;
  repairs: number;
  quarantined: number;
  rejected: number;
  blocked: number;
}

/** How the run spent its tool budget. Every number comes from an event, none is inferred. */
export interface Evidence {
  /** Executed-call budget from run.started; null for runs stored before it was recorded. */
  budget: number | null;
  /** Executed calls that returned a receipt, per tool. */
  byTool: Record<string, number>;
  /** Calls answered from the per-run cache. They cost no budget. */
  cached: number;
  /** Calls that executed, used a budget slot, then failed. */
  failed: number;
}

export interface RunView {
  runId: string | null;
  title: string;
  scenarioId: string;
  mode: "llm" | "simulation" | null;
  model: string;
  faults: string[];
  phase: "idle" | "running" | "completed" | "failed";
  agents: Record<AgentName, AgentStatus>;
  active: AgentName | null;
  /** Short per-agent result line shown under each graph node. */
  nodeNotes: Record<AgentName, string>;
  /** Retries and schema repairs attributed to each agent. */
  nodeWarnings: Record<AgentName, number>;
  counters: Counters;
  rounds: number;
  rejectedByRound: Record<number, number>;
  followUps: number;
  verified: number;
  /** Unsupported claims in the current verifier round; they count once the round closes without a revision. */
  unsupportedThisRound: number;
  policy: { auto: number; needs_approval: number; blocked: number };
  inputQuarantined: number;
  receipts: Record<string, ReceiptView>;
  receiptOrder: string[];
  entries: TraceEntry[];
  ingest: IngestSummary | null;
  report: Report | null;
  error: string | null;
  timeline: Timeline;
  evidence: Evidence;
  /** What the active agent said it is doing, for the status line. */
  activeNote: string;
  /** Latest verdict per hypothesis, in the order hypotheses were first checked. */
  verdicts: Record<string, VerdictView>;
  /** Arguments of each tool call, by call id, so a receipt can show what produced it. */
  callArgs: Record<string, ToolArgs>;
}

const perAgent = <T>(v: T): Record<AgentName, T> => Object.fromEntries(AGENT_ORDER.map((a) => [a, v])) as Record<AgentName, T>;

export function createView(): RunView {
  return {
    runId: null,
    title: "",
    scenarioId: "",
    mode: null,
    model: "",
    faults: [],
    phase: "idle",
    agents: perAgent<AgentStatus>("idle"),
    active: null,
    nodeNotes: perAgent(""),
    nodeWarnings: perAgent(0),
    counters: { tools: 0, cached: 0, retries: 0, repairs: 0, quarantined: 0, rejected: 0, blocked: 0 },
    rounds: 0,
    rejectedByRound: {},
    followUps: 0,
    verified: 0,
    unsupportedThisRound: 0,
    policy: { auto: 0, needs_approval: 0, blocked: 0 },
    inputQuarantined: 0,
    receipts: {},
    receiptOrder: [],
    entries: [],
    ingest: null,
    report: null,
    error: null,
    timeline: { agents: [], tools: [], marks: [], elapsed: 0 },
    evidence: { budget: null, byTool: {}, cached: 0, failed: 0 },
    activeNote: "",
    verdicts: {},
    callArgs: {},
  };
}

const fmtArgs = (args: ToolArgs): string =>
  Object.entries(args)
    .map(([k, v]) => `${k}=${v}`)
    .join(", ");

function activate(v: RunView, agent: AgentName): void {
  if (v.active && v.active !== agent && v.agents[v.active] === "active") v.agents[v.active] = "done";
  if (v.agents[agent] !== "warn" || v.active !== agent) v.agents[agent] = "active";
  v.active = agent;
}

/** Applies one event. Mutates and returns the view (callers re-render from it). */
export function applyEvent(v: RunView, e: RunEvent): RunView {
  const t = typeof e.t === "number" ? e.t : undefined;
  const add = (entry: TraceEntry) => v.entries.push(t === undefined ? entry : { ...entry, t });
  trackTimeline(v.timeline, e);
  switch (e.type) {
    case "run.started":
      Object.assign(v, { runId: e.runId, title: e.title, scenarioId: e.scenarioId, mode: e.mode, model: e.model, faults: e.faults, phase: "running" });
      v.evidence.budget = e.toolBudget ?? null;
      add({ agent: "sys", kind: "info", cat: "run", title: `Run started on "${e.title}"${e.faults.length ? `, injected faults: ${e.faults.join(", ")}` : ""}` });
      break;
    case "ingest.summary": {
      v.ingest = e.summary;
      const s = e.summary;
      add({ agent: "sys", kind: "info", cat: "run", title: `Ingested pasted incident: ${s.logEntries} log entries, ${s.deploys} deploys, ${s.metricSeries} metric series, service ${s.service}`, ingest: s });
      break;
    }
    case "guard.input_quarantine":
      v.inputQuarantined += e.lines.length;
      add({ agent: "guardian", kind: "bad", cat: "guard", title: `Quarantined ${e.lines.length} line(s) of the incident ${e.field} as possible prompt injection`, danger: e.lines });
      break;
    case "agent.started":
      activate(v, e.agent);
      v.activeNote = e.note;
      if (e.agent === "analyst") v.rounds = Math.max(v.rounds, e.round ?? 1);
      if (e.agent === "investigator" && e.note.startsWith("Analyst asked")) v.followUps++;
      add({ agent: e.agent, kind: "agent", cat: "agent", title: e.round ? `${e.note} (round ${e.round})` : e.note });
      break;
    case "agent.output": {
      const data = e.data as { calls?: unknown[]; hypotheses?: unknown[] } | unknown[];
      if (e.agent === "planner" && !Array.isArray(data) && data.calls) v.nodeNotes.planner = `${data.calls.length} calls planned`;
      if (e.agent === "analyst" && !Array.isArray(data) && data.hypotheses) v.nodeNotes.analyst = `${data.hypotheses.length} hypotheses, round ${v.rounds}`;
      if (e.agent === "remediator" && Array.isArray(data)) v.nodeNotes.remediator = `${data.length} actions proposed`;
      if (e.agent === "verifier" && !Array.isArray(data)) {
        // Same rule as the report: unsupported claims count only when the round is final, not when the analyst revises them.
        if ("verified" in data) v.counters.rejected += v.unsupportedThisRound;
        v.unsupportedThisRound = 0;
      }
      add({ agent: e.agent, kind: "out", cat: "agent", title: e.summary, detail: { summary: "structured output", content: JSON.stringify(e.data, null, 2) } });
      break;
    }
    case "tool.call":
      v.callArgs[e.callId] = e.args;
      add({ agent: e.agent, kind: "tool", cat: "tool", title: `call ${e.tool}(${fmtArgs(e.args)})`, ...(e.why ? { why: e.why } : {}) });
      break;
    case "tool.result": {
      v.counters[e.cached ? "cached" : "tools"]++;
      if (e.cached) v.evidence.cached++;
      else v.evidence.byTool[e.tool] = (v.evidence.byTool[e.tool] ?? 0) + 1;
      if (!v.receipts[e.receiptId]) {
        v.receipts[e.receiptId] = { id: e.receiptId, tool: e.tool, args: v.callArgs[e.callId] ?? {}, output: e.output, quarantined: e.quarantined, lines: e.lines, t: t ?? 0, durationMs: e.durationMs, attempts: e.attempts };
        v.receiptOrder.push(e.receiptId);
      }
      v.nodeNotes.investigator = `${v.receiptOrder.length} receipts`;
      const meta = e.cached ? "served from cache" : `${e.lines} lines, ${e.durationMs} ms, attempt ${e.attempts}`;
      add({ agent: e.agent, kind: "result", cat: "tool", receiptId: e.receiptId, title: `${e.tool} returned receipt ${e.receiptId} (${meta})` });
      break;
    }
    case "tool.error":
      if (e.spent) v.evidence.failed++;
      add({ agent: e.agent, kind: "bad", cat: "tool", title: `${e.tool} failed: ${e.error}` });
      break;
    case "retry": {
      v.counters.retries++;
      const agent: AgentName = e.scope === "tool" ? "investigator" : ((e.label.split(".")[0] as AgentName) ?? "planner");
      if (AGENT_ORDER.includes(agent)) v.nodeWarnings[agent]++;
      add({ agent: e.scope === "tool" ? "investigator" : "sys", kind: "warn", cat: e.scope === "tool" ? "tool" : "agent", title: `${e.scope} retry #${e.attempt} for ${e.label} in ${e.delayMs} ms: ${e.error}` });
      break;
    }
    case "model.repair":
      v.counters.repairs++;
      v.nodeWarnings[e.agent]++;
      add({ agent: e.agent, kind: "warn", cat: "agent", title: `Schema repair attempt ${e.attempt} for ${e.task}`, why: e.feedback });
      break;
    case "guard.quarantine":
      v.counters.quarantined += e.lines.length;
      add({ agent: "guardian", kind: "bad", cat: "guard", receiptId: e.receiptId, title: `Quarantined ${e.lines.length} line(s) of ${e.tool} output as possible prompt injection`, danger: e.lines });
      break;
    case "verify.result": {
      if (e.status === "verified") v.verified++;
      else if (e.status === "rejected") v.counters.rejected++;
      else v.unsupportedThisRound++;
      if (e.status === "rejected") {
        v.rejectedByRound[e.round] = (v.rejectedByRound[e.round] ?? 0) + 1;
        v.agents.verifier = "warn";
      }
      const rejected = Object.values(v.rejectedByRound).reduce((a, b) => a + b, 0);
      v.nodeNotes.verifier = `${v.verified} verified, ${rejected} rejected`;
      v.verdicts[e.hypothesisId] = { hypothesisId: e.hypothesisId, claim: e.claim, status: e.status, round: e.round, checks: e.checks, notes: e.notes, score: e.score };
      add({ agent: "verifier", kind: e.status === "verified" ? "good" : e.status === "rejected" ? "bad" : "warn", cat: "verify", title: `${e.hypothesisId} ${e.status}: ${e.claim}`, checks: e.checks, notes: e.notes });
      break;
    }
    case "policy.decision": {
      v.policy[e.decision]++;
      if (e.decision === "blocked") v.counters.blocked++;
      const p = v.policy;
      v.nodeNotes.guardian = [p.auto && `${p.auto} auto`, p.needs_approval && `${p.needs_approval} gated`, p.blocked && `${p.blocked} blocked`].filter(Boolean).join(", ");
      add({
        agent: "guardian",
        kind: e.decision === "blocked" ? "bad" : e.decision === "auto" ? "good" : "warn",
        cat: "policy",
        title: `${e.decision.replace("_", " ")} [${e.risk}] ${e.action.kind} ${e.action.target}`,
        why: `${e.action.detail}. Policy: ${e.reasons.join("; ")}`,
      });
      break;
    }
    case "run.completed":
      for (const a of AGENT_ORDER) if (v.agents[a] === "active") v.agents[a] = "done";
      v.agents.reporter = "done";
      v.active = null;
      v.activeNote = "";
      v.phase = "completed";
      v.report = e.report;
      v.nodeNotes.reporter = e.report.status === "root_cause_identified" ? "root cause verified" : "inconclusive";
      add({ agent: "sys", kind: "good", cat: "run", title: `Run completed in ${e.report.stats.durationMs} ms with status: ${e.report.status.replaceAll("_", " ")}` });
      break;
    case "run.failed":
      if (v.active && (v.agents[v.active] === "active" || v.agents[v.active] === "warn")) v.agents[v.active] = "failed";
      v.active = null;
      v.activeNote = "";
      v.phase = "failed";
      v.error = e.error;
      add({ agent: "sys", kind: /aborted/i.test(e.error) ? "warn" : "bad", cat: "run", title: /aborted/i.test(e.error) ? "Run stopped before the reporter finished" : `Run failed: ${e.error}` });
      break;
  }
  return v;
}

function trackTimeline(tl: Timeline, e: RunEvent): void {
  const t = typeof e.t === "number" ? e.t : tl.elapsed;
  tl.elapsed = Math.max(tl.elapsed, t);
  const open = tl.agents.at(-1);
  const close = () => {
    if (open && open.end === null) open.end = t;
  };
  switch (e.type) {
    case "agent.started":
      close();
      tl.agents.push({ agent: e.agent, ...(e.round ? { round: e.round } : {}), start: t, end: null });
      break;
    case "tool.result":
      if (e.cached || e.startT === undefined) tl.tools.push({ tool: e.tool, receiptId: e.receiptId, start: t, end: t, cached: e.cached, attempts: e.attempts });
      else tl.tools.push({ tool: e.tool, receiptId: e.receiptId, start: e.startT, end: e.startT + e.durationMs, cached: false, attempts: e.attempts });
      break;
    case "tool.error":
      tl.marks.push({ t, tone: "bad", label: `${e.tool} failed` });
      break;
    case "retry":
      tl.marks.push({ t, tone: "warn", label: `${e.scope} retry ${e.label}` });
      break;
    case "model.repair":
      tl.marks.push({ t, tone: "warn", label: `schema repair ${e.task}` });
      break;
    case "verify.result":
      if (e.status === "rejected") tl.marks.push({ t, tone: "bad", label: `${e.hypothesisId} rejected` });
      break;
    case "policy.decision":
      if (e.decision === "blocked") tl.marks.push({ t, tone: "bad", label: `blocked ${e.action.kind}` });
      break;
    case "run.completed":
    case "run.failed":
      close();
      break;
  }
}

export function replay(events: readonly RunEvent[]): RunView {
  return events.reduce(applyEvent, createView());
}

/** Plain-language summary for screen readers, kept in sync with the graph. */
export function graphLabel(v: RunView): string {
  if (v.phase === "idle") return "Agent execution graph, idle.";
  const active = v.active ? `${v.active} is working.` : v.phase === "completed" ? "Run complete." : v.phase === "failed" ? "Run failed." : "";
  const rejected = Object.values(v.rejectedByRound).reduce((a, b) => a + b, 0);
  return `Agent execution graph. ${active} ${v.receiptOrder.length} receipts, ${v.verified} claims verified, ${rejected} rejected, ${v.counters.quarantined + v.inputQuarantined} lines quarantined, ${v.policy.blocked} actions blocked.`;
}

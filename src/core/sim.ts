import type { HypothesizeInput, InvestigateInput, PlanInput, RemediateInput } from "./tasks";
import { toolKey } from "./tools";
import type { Action, CompactReceipt, Evidence, Hypotheses, Hypothesis, Investigation, Plan, Reasoner, ReasonRequest, Remediation, ToolCall } from "./types";

/**
 * Simulation mode reasoner. It is NOT a language model: it is a set of deterministic
 * heuristics that read the same receipts an LLM would see and emit the same JSON shapes.
 * Everything downstream (tool execution, receipts, verification, policy) runs unchanged.
 */

const SERVICE_RE = /\b([a-z][a-z0-9]*(?:-[a-z0-9]+)*-(?:api|service|svc|worker))\b/;
const LOG_RE = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ) (\S+) (ERROR|WARN|INFO) (.+)$/;
const DEPLOY_RE = /^(d-\d+) (\S+) (\d{4}-\S+Z) by (\S+) commit (\w+) "(.*)"$/;
const SUMMARY_RE = /^summary: (\S+) baseline=([\d.]+) peak=([\d.]+) at (\S+) ratio=([\d.]+)$/;
const DIFF_RE = /^([+-]) ([A-Z][A-Z0-9_]*)=(\S+)/;
const STOP = new Set(["the", "and", "for", "with", "from", "after", "error", "errors", "request", "returned", "changes", "page", "add", "new"]);

const linesOf = (s: string): string[] => s.split("\n");
const tokens = (s: string): Set<string> =>
  new Set(s.toLowerCase().split(/[^a-z]+/).filter((t) => t.length >= 3 && !STOP.has(t)));
const overlap = (a: Set<string>, b: Set<string>): number => [...a].filter((t) => b.has(t)).length;
const minutes = (a: string, b: string): number => (Date.parse(b) - Date.parse(a)) / 60_000;

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Pick the affected service. Catalog names mentioned in the report win (most mentions, then
 * the longer name, so "orders-api" beats "orders"), then the naming-convention regex, then a
 * catalog with exactly one entry.
 */
export function resolveService(text: string, catalog: readonly string[]): string | undefined {
  let best: { name: string; hits: number } | undefined;
  for (const name of catalog) {
    const hits = (text.match(new RegExp(`(?<![\\w-])${escapeRe(name)}(?![\\w-])`, "gi")) ?? []).length;
    if (!hits) continue;
    if (!best || hits > best.hits || (hits === best.hits && name.length > best.name.length)) best = { name, hits };
  }
  return best?.name ?? SERVICE_RE.exec(text)?.[1] ?? (catalog.length === 1 ? catalog[0] : undefined);
}

export function simPlan(input: PlanInput): Plan {
  const text = input.incident.title + " " + input.incident.report;
  const service = resolveService(text, input.services ?? []) ?? "unknown-service";
  const symptoms = input.incident.report
    .split(/(?<=\.)\s+/)
    .slice(0, 3)
    .map((s) => s.slice(0, 200));
  const calls: ToolCall[] = [
    { tool: "search_logs", args: { service, level: "ERROR", limit: 40 }, why: "Find the error signature and when it started" },
    { tool: "search_logs", args: { service, level: "WARN", limit: 20 }, why: "Warnings often lead errors" },
    { tool: "get_deploys", args: { service, windowMinutes: 360 }, why: "Most incidents follow a change" },
    { tool: "list_metrics", args: { service }, why: "See which signals exist before querying them" },
    { tool: "read_runbook", args: { service }, why: "Known failure modes and safe mitigations" },
  ];
  return { service, symptoms, calls };
}

export function simInvestigate(input: InvestigateInput): Investigation {
  const done = new Set(input.executed);
  const calls: ToolCall[] = [];
  for (const r of input.receipts) {
    if (r.tool === "list_metrics") {
      for (const m of r.output.matchAll(/^- ([a-z0-9_]+)/gm)) {
        calls.push({ tool: "query_metric", args: { name: m[1] as string }, why: "Quantify the impact and its start time" });
      }
    }
    if (r.tool === "get_deploys") {
      for (const m of r.output.matchAll(/^(d-\d+) /gm)) {
        calls.push({ tool: "get_config_diff", args: { deployId: m[1] as string }, why: "Check what this deploy changed" });
      }
    }
  }
  const unique = new Map<string, ToolCall>();
  for (const c of calls) {
    const k = toolKey(c);
    if (!done.has(k) && !unique.has(k)) unique.set(k, c);
  }
  return { calls: [...unique.values()].slice(0, 8) };
}

interface LogEntry { receiptId: string; line: string; ts: string; level: string; msg: string }
interface DeployEntry { receiptId: string; line: string; id: string; service: string; ts: string; message: string }
interface MetricEntry { receiptId: string; line: string; name: string; baseline: string; peak: string; ratio: number }
interface Change { key: string; old?: string; next?: string; minusLine?: string; plusLine?: string }

function parseLogs(receipts: CompactReceipt[]): LogEntry[] {
  const out: LogEntry[] = [];
  for (const r of receipts.filter((x) => x.tool === "search_logs")) {
    for (const line of linesOf(r.output)) {
      const m = LOG_RE.exec(line);
      if (m) out.push({ receiptId: r.id, line, ts: m[1] as string, level: m[3] as string, msg: m[4] as string });
    }
  }
  return out;
}

function parseDeploys(receipts: CompactReceipt[]): DeployEntry[] {
  const seen = new Map<string, DeployEntry>();
  for (const r of receipts.filter((x) => x.tool === "get_deploys")) {
    for (const line of linesOf(r.output)) {
      const m = DEPLOY_RE.exec(line);
      if (m && !seen.has(m[1] as string)) {
        seen.set(m[1] as string, { receiptId: r.id, line, id: m[1] as string, service: m[2] as string, ts: m[3] as string, message: m[6] as string });
      }
    }
  }
  return [...seen.values()];
}

function bestMetric(receipts: CompactReceipt[]): MetricEntry | undefined {
  let best: MetricEntry | undefined;
  for (const r of receipts.filter((x) => x.tool === "query_metric")) {
    for (const line of linesOf(r.output)) {
      const m = SUMMARY_RE.exec(line);
      if (!m) continue;
      const ratio = Number(m[5]);
      if (ratio >= 3 && (!best || ratio > best.ratio)) {
        best = { receiptId: r.id, line, name: m[1] as string, baseline: m[2] as string, peak: m[3] as string, ratio };
      }
    }
  }
  return best;
}

function parseChanges(output: string): Change[] {
  const map = new Map<string, Change>();
  for (const line of linesOf(output)) {
    const m = DIFF_RE.exec(line);
    if (!m) continue;
    const key = m[2] as string;
    const c = map.get(key) ?? { key };
    if (m[1] === "-") {
      c.old = m[3];
      c.minusLine = line;
    } else {
      c.next = m[3];
      c.plusLine = line;
    }
    map.set(key, c);
  }
  return [...map.values()];
}

export function simHypothesize(input: HypothesizeInput): Hypotheses {
  const { receipts, service } = input;
  const errors = parseLogs(receipts)
    .filter((e) => e.level === "ERROR")
    .sort((a, b) => a.ts.localeCompare(b.ts));

  if (!errors.length) {
    const r0 = receipts.find((r) => r.tool === "search_logs") ?? receipts[0];
    return {
      hypotheses: [
        {
          id: "h1",
          category: "unknown",
          claim: `No error level log lines were found for ${service} in the searched window.`,
          evidence: [{ receiptId: r0?.id ?? "none", quote: r0 ? (linesOf(r0.output)[0] as string) : "none" }],
        },
      ],
      followUps: [],
    };
  }

  const sig = (msg: string): string => msg.replace(/\d+(\.\d+)?/g, "#");
  const counts = new Map<string, number>();
  for (const e of errors) counts.set(sig(e.msg), (counts.get(sig(e.msg)) ?? 0) + 1);
  let topSig = sig(errors[0]!.msg);
  for (const [s, n] of counts) if (n > (counts.get(topSig) ?? 0)) topSig = s;
  const rep = errors.find((e) => sig(e.msg) === topSig) as LogEntry;
  const phrase = rep.msg
    .replace(/\([^)]*\)/g, "")
    .replace(/\d+(\.\d+)?[a-zA-Z]*/g, "")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 5)
    .join(" ");
  const errorTokens = tokens([...counts.keys()].join(" "));

  const metric = bestMetric(receipts);
  const metricPart = metric ? ` and ${metric.name} rose from a baseline of ${metric.baseline} to a peak of ${metric.peak}` : "";

  const diffs = new Map<string, { receiptId: string; output: string }>();
  for (const r of receipts.filter((x) => x.tool === "get_config_diff")) diffs.set(String(r.args.deployId), { receiptId: r.id, output: r.output });

  const relevance = (d: DeployEntry): number => overlap(tokens(d.message + " " + (diffs.get(d.id)?.output ?? "").replace(/^config diff.*$/m, "")), errorTokens);
  const candidates = parseDeploys(receipts)
    .filter((d) => d.ts <= rep.ts && minutes(d.ts, rep.ts) <= 360)
    .sort((a, b) => b.ts.localeCompare(a.ts));
  let suspect: DeployEntry | undefined;
  for (const d of candidates) if (relevance(d) > 0 && (!suspect || relevance(d) > relevance(suspect))) suspect = d;

  const memoryish = /oom|out of memory|heap|memory limit/i.test(rep.msg);
  const upstreamish = /\b429\b|rate.?limit|upstream/i.test(rep.msg);
  const evidence: Evidence[] = [];
  const hypotheses: Hypothesis[] = [];

  if (suspect) {
    const diff = diffs.get(suspect.id);
    const changes = diff ? parseChanges(diff.output) : [];
    const ranked = [...changes]
      .map((c) => ({ c, score: overlap(tokens(c.key), errorTokens) }))
      .sort((a, b) => b.score - a.score);
    const relevant = ranked.filter((x) => x.score > 0).map((x) => x.c).slice(0, 2);
    const picked = relevant.length ? relevant : ranked.slice(0, 1).map((x) => x.c);
    const primary = picked[0];
    const describe = (c: Change): string =>
      c.old !== undefined && c.next !== undefined ? `changed ${c.key} from ${c.old} to ${c.next}` : c.next !== undefined ? `set ${c.key} to ${c.next}` : `removed ${c.key}`;
    // Mention changes that carry an old value first; they are the clearest regressions.
    picked.sort((a, b) => Number(b.old !== undefined) - Number(a.old !== undefined));
    const changeText = picked.length ? picked.map(describe).join(" and ") : `shipped "${suspect.message}"`;
    evidence.push({ receiptId: suspect.receiptId, quote: suspect.line });
    for (const c of picked) {
      if (diff && c.minusLine) evidence.push({ receiptId: diff.receiptId, quote: c.minusLine });
      if (diff && c.plusLine) evidence.push({ receiptId: diff.receiptId, quote: c.plusLine });
    }
    evidence.push({ receiptId: rep.receiptId, quote: rep.line });
    if (metric) evidence.push({ receiptId: metric.receiptId, quote: metric.line });
    hypotheses.push({
      id: "h1",
      category: memoryish ? "resource_exhaustion" : primary ? "config_change" : "bad_deploy",
      claim: `Deploy ${suspect.id} to ${suspect.service} ${changeText}; "${phrase}" errors started at ${rep.ts}${metricPart}.`,
      evidence,
      suspectDeployId: suspect.id,
    });
  } else if (upstreamish) {
    const runbook = receipts.find((r) => r.tool === "read_runbook");
    const rbLine = runbook ? linesOf(runbook.output).find((l) => /429|rate.?limit/i.test(l)) : undefined;
    evidence.push({ receiptId: rep.receiptId, quote: rep.line });
    if (metric) evidence.push({ receiptId: metric.receiptId, quote: metric.line });
    if (runbook && rbLine) evidence.push({ receiptId: runbook.id, quote: rbLine });
    hypotheses.push({
      id: "h1",
      category: "upstream_dependency",
      claim: `${service} is failing on an upstream dependency: "${phrase}" errors started at ${rep.ts}${metricPart}.`,
      evidence,
    });
  } else {
    evidence.push({ receiptId: rep.receiptId, quote: rep.line });
    if (metric) evidence.push({ receiptId: metric.receiptId, quote: metric.line });
    hypotheses.push({
      id: "h1",
      category: memoryish ? "resource_exhaustion" : "unknown",
      claim: `"${phrase}" errors in ${service} started at ${rep.ts}${metricPart}, with no correlated deploy found.`,
      evidence,
    });
  }

  const weak = candidates.find((d) => d.id !== suspect?.id && relevance(d) === 0);
  if (weak) {
    hypotheses.push({
      id: "h2",
      category: "bad_deploy",
      claim: `Deploy ${weak.id} ("${weak.message}") to ${weak.service} shipped inside the incident window and could be involved.`,
      evidence: [{ receiptId: weak.receiptId, quote: weak.line }],
      suspectDeployId: weak.id,
    });
  }
  return { hypotheses, followUps: [] };
}

export function simRemediate(input: RemediateInput): Remediation {
  const { service } = input;
  const rb = input.receipts.find((r) => r.tool === "read_runbook")?.output ?? "";
  const owner = /Owner:\s*(\S+)/.exec(rb)?.[1] ?? `${service}-oncall`;
  const top = input.findings[0];
  const actions: Action[] = [];
  if (top) {
    const hypothesisId = top.id;
    if (top.suspectDeployId) {
      actions.push({
        kind: "rollback_deploy",
        target: top.suspectDeployId,
        detail: `roll ${service} back to the release before ${top.suspectDeployId}`,
        rationale: "The verified finding ties the failure to this deploy, and rollback is the fastest reversible fix.",
        hypothesisId,
      });
      const minus = top.citations.map((c) => c.quote.trim()).find((q) => /^- [A-Z][A-Z0-9_]*=\S+/.test(q));
      if (minus) {
        actions.push({ kind: "set_config", target: service, detail: minus.slice(2), rationale: "Restore the previous value if a full rollback is not possible.", hypothesisId });
      }
    }
    if (top.category === "resource_exhaustion") {
      const n = /up to (\d+) replicas/.exec(rb)?.[1];
      if (n) actions.push({ kind: "scale_service", target: service, detail: `replicas=${n}`, rationale: "Temporary headroom while the fix rolls out, within the runbook cap.", hypothesisId });
      actions.push({ kind: "run_command", target: service, detail: `kubectl top pods -l app=${service}`, rationale: "Confirm memory pressure per pod.", hypothesisId });
    }
    if (top.category === "upstream_dependency") {
      const flag = /flag ([a-z0-9_]+)/.exec(rb)?.[1];
      if (flag) actions.push({ kind: "toggle_flag", target: flag, detail: "enable", rationale: "Runbook mitigation for upstream rate limiting.", hypothesisId });
      const cfg = /([A-Z][A-Z0-9_]+) to (\d+)/.exec(rb);
      if (cfg) actions.push({ kind: "set_config", target: service, detail: `${cfg[1]}=${cfg[2]}`, rationale: "Reduce pressure on the upstream per the runbook.", hypothesisId });
    }
    actions.push({ kind: "page_oncall", target: owner, detail: `share verified finding ${top.id} with its receipts`, rationale: "Keep the owning team in the loop.", hypothesisId });
  } else {
    actions.push({ kind: "page_oncall", target: owner, detail: "nothing verified, escalate with the receipt ledger", rationale: "Inconclusive triage.", hypothesisId: "none" });
  }
  return { actions: actions.slice(0, 6) };
}

export class SimulationReasoner implements Reasoner {
  readonly mode = "simulation" as const;
  readonly model = "deterministic-heuristics-v1";

  async generate(req: ReasonRequest): Promise<string> {
    switch (req.task) {
      case "plan":
        return JSON.stringify(simPlan(req.input as PlanInput));
      case "investigate":
        return JSON.stringify(simInvestigate(req.input as InvestigateInput));
      case "hypothesize":
        return JSON.stringify(simHypothesize(req.input as HypothesizeInput));
      case "remediate":
        return JSON.stringify(simRemediate(req.input as RemediateInput));
    }
  }
}

import { z } from "zod";
import { scanForInjection } from "./guards";
import { canonicalJson, sha256Hex } from "./hash";
import { INCIDENT_LIMITS as L, utf8Bytes } from "./limits";
import { type Deploy, type Level, type LogLine, type Metric, type Scenario, serviceCatalog } from "./scenarios";
import { resolveService } from "./sim";
import { FAULTS, type IngestSummary } from "./types";

/**
 * Turns a pasted incident (free-form logs, metrics, deploy notes) into a Scenario, so the
 * exact same tools, guard, ledger, verifier and policy run on it. Parsing is tolerant; the
 * output is canonical, because the tools render it in the format the agents and the
 * simulation heuristics expect. Nothing is invented: every inference and every assigned
 * label is counted in the summary, and a log with no timestamps at all is refused.
 */

const withinBytes = (max: number) => (s: string) => utf8Bytes(s) <= max;
const kb = (max: number) => `${Math.round(max / 1024)} KB`;

export const CustomIncidentSchema = z
  .object({
    title: z.string().trim().min(L.titleMin).max(L.titleMax),
    report: z.string().trim().min(L.reportMin).max(L.reportMax),
    service: z.string().trim().max(L.serviceMax).regex(/^[A-Za-z0-9._-]*$/, "service may only contain letters, digits, dot, dash and underscore").optional(),
    logs: z
      .string()
      .min(1, "logs are required")
      .refine(withinBytes(L.logsBytes), `logs must be at most ${kb(L.logsBytes)}`)
      .refine((s) => s.split(/\r?\n/).length <= L.logLines, `logs must have at most ${L.logLines} lines`)
      .refine((s) => s.split(/\r?\n/).every((l) => l.length <= L.lineChars), `every log line must be at most ${L.lineChars} characters`),
    metrics: z.string().refine(withinBytes(L.metricsBytes), `metrics must be at most ${kb(L.metricsBytes)}`).optional(),
    deployNotes: z.string().refine(withinBytes(L.deployNotesBytes), `deployNotes must be at most ${kb(L.deployNotesBytes)}`).optional(),
    runbook: z.string().refine(withinBytes(L.runbookBytes), `runbook must be at most ${kb(L.runbookBytes)}`).optional(),
    startedAt: z.string().datetime({ offset: true }).optional(),
    faults: z.array(z.enum(FAULTS)).max(FAULTS.length).optional(),
  })
  .strict();
export type CustomIncident = z.infer<typeof CustomIncidentSchema>;

export class IngestError extends Error {
  override name = "IngestError";
}

// ---------- timestamps ----------

const TS_RE = /^\[?(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2})?)(?:[.,](\d+))?\s?(Z|z|UTC|[+-]\d{2}:?\d{2})?\]?/;

export const canonicalTs = (ms: number): string => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(".000Z", "Z");

/** Parses a leading timestamp. Missing zones are read as UTC. Returns the canonical form and the remaining text. */
export function parseLeadingTs(text: string): { ts: string; rest: string } | null {
  const m = TS_RE.exec(text);
  if (!m) return null;
  const [, date, hm, , zoneRaw] = m;
  const time = (hm as string).length === 5 ? `${hm}:00` : hm;
  let zone = !zoneRaw || /^(z|utc)$/i.test(zoneRaw) ? "Z" : zoneRaw;
  if (/^[+-]\d{4}$/.test(zone)) zone = `${zone.slice(0, 3)}:${zone.slice(3)}`;
  const ms = Date.parse(`${date}T${time}${zone}`);
  if (!Number.isFinite(ms)) return null;
  return { ts: canonicalTs(ms), rest: text.slice(m[0].length) };
}

function tsFromValue(v: unknown): string | null {
  if (typeof v === "number" && Number.isFinite(v)) return canonicalTs(v > 1e12 ? v : v * 1000);
  if (typeof v === "string") {
    if (/^\d{10}(\.\d+)?$/.test(v)) return canonicalTs(Number(v) * 1000);
    if (/^\d{13}$/.test(v)) return canonicalTs(Number(v));
    return parseLeadingTs(v.trim())?.ts ?? null;
  }
  return null;
}

// ---------- logs ----------

const LEVELS: Record<string, Level> = {
  TRACE: "INFO", DEBUG: "INFO", INFO: "INFO", NOTICE: "INFO",
  WARN: "WARN", WARNING: "WARN",
  ERR: "ERROR", ERROR: "ERROR", SEVERE: "ERROR", CRIT: "ERROR", CRITICAL: "ERROR", FATAL: "ERROR", PANIC: "ERROR", EMERG: "ERROR", ALERT: "ERROR",
};
const SERVICE_NAME = /^[A-Za-z][A-Za-z0-9._-]{0,79}$/;
const CONTINUATION = /^(\s+\S|at\s|Caused by[: ]|Traceback|During handling|\.\.\.\s*\d* more|File "|[A-Z][\w.$]*(?:Error|Exception)\b:?)/;
const ERROR_HINT = /\b(error|exception|panic|fatal|traceback|segfault|oomkilled|out of memory)\b|\b(?:status|code|http\/\d(?:\.\d)?)[=: ]*5\d\d\b|\s5\d\d\s(?:internal|bad gateway|service unavailable|gateway timeout)/i;
const WARN_HINT = /\b(warn(?:ing)?|retry(?:ing)?|timed? ?out|degraded|slow|throttl\w*)\b/i;

const levelOf = (token: string | undefined): Level | undefined => (token ? LEVELS[token.replace(/^[[(<]+|[\])>:,]+$/g, "").toUpperCase()] : undefined);
const inferLevel = (msg: string): Level => (ERROR_HINT.test(msg) ? "ERROR" : WARN_HINT.test(msg) ? "WARN" : "INFO");

interface RawEntry {
  ts: string | null;
  level: Level | undefined;
  service: string | undefined;
  msg: string;
}

function parseLogfmt(rest: string): Partial<RawEntry> | null {
  if (!/(^|\s)(level|lvl|severity)=/.test(rest)) return null;
  const pairs = new Map<string, string>();
  for (const m of rest.matchAll(/([A-Za-z_][\w.]*)=("(?:[^"\\]|\\.)*"|\S+)/g)) pairs.set((m[1] as string).toLowerCase(), (m[2] as string).replace(/^"|"$/g, "").replace(/\\"/g, '"'));
  const msg = pairs.get("msg") ?? pairs.get("message") ?? rest;
  return { level: levelOf(pairs.get("level") ?? pairs.get("lvl") ?? pairs.get("severity")), service: pairs.get("service") ?? pairs.get("svc") ?? pairs.get("app"), msg };
}

function parseJsonLine(line: string): RawEntry | null {
  const t = line.trim();
  if (!t.startsWith("{") || !t.endsWith("}")) return null;
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(t) as Record<string, unknown>;
  } catch {
    return null;
  }
  const pick = (...keys: string[]) => keys.map((k) => o[k]).find((v) => v !== undefined && v !== null && v !== "");
  const ts = tsFromValue(pick("ts", "timestamp", "time", "@timestamp", "date"));
  const levelRaw = pick("level", "severity", "lvl", "levelname");
  const service = pick("service", "app", "component", "logger_name", "svc");
  let msg = String(pick("msg", "message", "event", "text") ?? "");
  const err = pick("error", "err", "exception", "stack");
  if (err !== undefined) msg = `${msg} ${typeof err === "string" ? err : JSON.stringify(err)}`.trim();
  if (!msg) msg = JSON.stringify(o);
  return { ts, level: levelOf(typeof levelRaw === "string" ? levelRaw : undefined), service: typeof service === "string" && SERVICE_NAME.test(service) ? service : undefined, msg };
}

function parsePlainLine(line: string): RawEntry {
  const lead = parseLeadingTs(line.trim());
  let rest = (lead ? lead.rest : line).trim();
  const logfmt = parseLogfmt(rest);
  if (logfmt) return { ts: lead?.ts ?? null, level: logfmt.level, service: logfmt.service && SERVICE_NAME.test(logfmt.service) ? logfmt.service : undefined, msg: logfmt.msg ?? rest };
  let level: Level | undefined;
  let service: string | undefined;
  for (let i = 0; i < 3; i++) {
    const m = /^(\S+)\s*/.exec(rest);
    if (!m) break;
    const tok = m[1] as string;
    const bare = tok.replace(/^[[(<]+|[\])>:,]+$/g, "");
    const next = /^\S+\s+(\S+)/.exec(rest)?.[1];
    if (!level && levelOf(tok)) {
      level = levelOf(tok);
    } else if (!service && /^\[[^\]]+\]:?$/.test(tok) && SERVICE_NAME.test(bare)) {
      service = bare;
    } else if (!service && !level && SERVICE_NAME.test(bare) && levelOf(next)) {
      service = bare;
    } else {
      break;
    }
    rest = rest.slice(m[0].length);
  }
  return { ts: lead?.ts ?? null, level, service, msg: rest };
}

interface LogParse {
  entries: RawEntry[];
  continuationLines: number;
  inferredLevels: number;
}

export function parseLogs(text: string): LogParse {
  const entries: RawEntry[] = [];
  let continuationLines = 0;
  let inferredLevels = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const prev = entries.at(-1);
    if (prev && !parseLeadingTs(line.trim()) && CONTINUATION.test(line)) {
      if (prev.msg.length < 4000) prev.msg = `${prev.msg} | ${line.trim()}`.slice(0, 4000);
      continuationLines++;
      continue;
    }
    const e = parseJsonLine(line) ?? parsePlainLine(line);
    if (!e.msg.trim()) e.msg = "(empty message)";
    if (!e.level) {
      e.level = inferLevel(e.msg);
      inferredLevels++;
    }
    entries.push(e);
  }
  return { entries, continuationLines, inferredLevels };
}

// ---------- deploys ----------

const CANON_DEPLOY_RE = /^(d-\d+)\s+(\S+)\s+(\d{4}-\S+)\s+by\s+(\S+)\s+commit\s+(\w+)\s+"(.*)"\s*$/;
const DIFF_LINE_RE = /^\s*([+-])\s*([A-Z][A-Z0-9_]*)\s*=\s*(\S+)/;
const CONTEXT_LINE_RE = /^\s+([A-Z][A-Z0-9_]*)\s*=\s*(\S+)/;

interface DraftDeploy {
  id?: string;
  service: string;
  ts: string;
  author: string;
  commit: string;
  message: string;
  diff: string[];
}

/** A timestamp somewhere inside a note ("d-7 2026-12-12T09:58:00Z orders ..."), with the rest of the line kept around it. */
function embeddedTs(line: string): { ts: string; rest: string } | null {
  const at = line.search(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/);
  if (at <= 0) return null;
  const found = parseLeadingTs(line.slice(at));
  return found ? { ts: found.ts, rest: `${line.slice(0, at).trimEnd()} ${found.rest.trimStart()}` } : null;
}

export function parseDeployNotes(text: string, primary: string, known: ReadonlySet<string>): { deploys: DraftDeploy[]; warnings: string[] } {
  const deploys: DraftDeploy[] = [];
  const warnings: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const diff = DIFF_LINE_RE.exec(line);
    const ctx = !diff && CONTEXT_LINE_RE.exec(line);
    if (diff || ctx) {
      const current = deploys.at(-1);
      if (!current) {
        warnings.push(`config line before any deploy was ignored: ${line.trim().slice(0, 80)}`);
        continue;
      }
      current.diff.push(diff ? `${diff[1]} ${diff[2]}=${diff[3]}` : `  ${(ctx as RegExpExecArray)[1]}=${(ctx as RegExpExecArray)[2]}`);
      continue;
    }
    const canon = CANON_DEPLOY_RE.exec(line.trim());
    if (canon) {
      const ts = parseLeadingTs(canon[3] as string)?.ts;
      if (ts) {
        deploys.push({ id: canon[1], service: canon[2] as string, ts, author: canon[4] as string, commit: canon[5] as string, message: canon[6] as string, diff: [] });
        continue;
      }
    }
    const lead = parseLeadingTs(line.trim()) ?? embeddedTs(line.trim());
    if (!lead) {
      warnings.push(`deploy note line without a timestamp was ignored: ${line.trim().slice(0, 80)}`);
      continue;
    }
    let rest = lead.rest.trim();
    const id = /\b(d-\d+)\b/.exec(rest)?.[1];
    const author = /\bby\s+@?([\w.-]+)/i.exec(rest)?.[1] ?? "unknown";
    const commit = /\b(?:commit|sha)[=:\s]+([0-9a-f]{6,40})\b/i.exec(rest)?.[1] ?? /\b([0-9a-f]{7,40})\b/.exec(rest)?.[1] ?? "unknown";
    const svcAfterVerb = /\b(?:deployed|deploy|released|release|rolled out|rollout of|shipped)\s+([A-Za-z][A-Za-z0-9._-]*)/i.exec(rest)?.[1];
    const svcKv = /\bservice[=:\s]+([A-Za-z][A-Za-z0-9._-]*)/i.exec(rest)?.[1];
    const service = [svcKv, svcAfterVerb].find((s) => s && SERVICE_NAME.test(s) && (known.has(s) || !/^(to|the|a|an|version|v?\d)/i.test(s))) ?? primary;
    const quoted = /"([^"]+)"/.exec(rest)?.[1];
    const afterColon = /(?::|\s-\s)\s*(.+)$/.exec(rest)?.[1];
    if (id) rest = rest.replace(id, "");
    const message = (quoted ?? afterColon ?? rest).replace(/"/g, "'").trim().slice(0, 200) || "no message";
    deploys.push({ ...(id ? { id } : {}), service, ts: lead.ts, author, commit, message, diff: [] });
  }
  return { deploys, warnings };
}

function assignDeployIds(drafts: DraftDeploy[]): { deploys: Deploy[]; assigned: string[] } {
  const sorted = [...drafts].sort((a, b) => a.ts.localeCompare(b.ts));
  const used = new Set(sorted.map((d) => d.id).filter((x): x is string => !!x));
  const assigned: string[] = [];
  let n = 1;
  const deploys = sorted.map((d) => {
    let id = d.id;
    if (!id) {
      while (used.has(`d-${n}`)) n++;
      id = `d-${n}`;
      used.add(id);
      assigned.push(id);
    }
    return { id, service: d.service, ts: d.ts, author: d.author, commit: d.commit, message: d.message, diff: d.diff };
  });
  return { deploys, assigned };
}

// ---------- metrics ----------

interface RawPoint {
  ts: string;
  name: string;
  value: number;
  service?: string;
  unit?: string;
}

export function parseMetrics(text: string): { points: RawPoint[]; warnings: string[] } {
  const warnings: string[] = [];
  const t = text.trim();
  if (!t) return { points: [], warnings };
  if (t.startsWith("[")) {
    let arr: unknown;
    try {
      arr = JSON.parse(t);
    } catch {
      return { points: [], warnings: ["metrics looked like JSON but did not parse; ignored"] };
    }
    const points: RawPoint[] = [];
    for (const o of Array.isArray(arr) ? (arr as Record<string, unknown>[]) : []) {
      const ts = tsFromValue(o.ts ?? o.timestamp ?? o.time);
      const name = String(o.name ?? o.metric ?? "");
      const value = Number(o.value);
      if (ts && /^[A-Za-z_][\w.:-]*$/.test(name) && Number.isFinite(value)) {
        points.push({ ts, name, value, ...(typeof o.service === "string" ? { service: o.service } : {}), ...(typeof o.unit === "string" ? { unit: o.unit } : {}) });
      }
    }
    return { points, warnings };
  }
  const lines = t.split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith("#"));
  const header = lines[0]?.toLowerCase().split(",").map((h) => h.trim()) ?? [];
  const col = (...names: string[]) => header.findIndex((h) => names.includes(h));
  const points: RawPoint[] = [];
  let skipped = 0;
  if (header.length > 1 && col("value") >= 0 && col("timestamp", "ts", "time") >= 0) {
    const [ti, ni, vi, si, ui] = [col("timestamp", "ts", "time"), col("metric", "name"), col("value"), col("service"), col("unit")];
    for (const line of lines.slice(1)) {
      const cells = line.split(",").map((c) => c.trim());
      const ts = tsFromValue(cells[ti]);
      const name = ni >= 0 ? cells[ni] ?? "" : "value";
      const value = Number(cells[vi]);
      if (!ts || !name || !Number.isFinite(value)) {
        skipped++;
        continue;
      }
      points.push({ ts, name, value, ...(si >= 0 && cells[si] ? { service: cells[si] } : {}), ...(ui >= 0 && cells[ui] ? { unit: cells[ui] } : {}) });
    }
  } else {
    for (const line of lines) {
      const lead = parseLeadingTs(line.trim());
      const m = lead && /^\s*,?\s*([A-Za-z_][\w.:-]*)\s*[,=\s]\s*(-?\d+(?:\.\d+)?)\s*([A-Za-z%/]+)?\s*$/.exec(lead.rest);
      if (!lead || !m) {
        skipped++;
        continue;
      }
      points.push({ ts: lead.ts, name: m[1] as string, value: Number(m[2]), ...(m[3] ? { unit: m[3] } : {}) });
    }
  }
  if (skipped) warnings.push(`${skipped} metric line(s) could not be parsed and were ignored`);
  return { points, warnings };
}

function buildSeries(points: RawPoint[], primary: string): Metric[] {
  const byKey = new Map<string, { m: Metric; seen: Map<string, number> }>();
  for (const p of points) {
    const service = p.service && SERVICE_NAME.test(p.service) ? p.service : primary;
    const key = `${service}\u0000${p.name}`;
    let entry = byKey.get(key);
    if (!entry) byKey.set(key, (entry = { m: { name: p.name, service, unit: p.unit ?? "value", points: [] }, seen: new Map() }));
    if (p.unit && entry.m.unit === "value") entry.m.unit = p.unit;
    entry.seen.set(p.ts, p.value);
  }
  return [...byKey.values()].map(({ m, seen }) => ({ ...m, points: [...seen.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([ts, value]) => ({ ts, value })) }));
}

// ---------- assembly ----------

const slug = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);

export async function ingestIncident(input: CustomIncident): Promise<{ scenario: Scenario; summary: IngestSummary }> {
  const warnings: string[] = [];
  const quarantined: IngestSummary["quarantined"] = [];

  const titleScan = scanForInjection(input.title);
  if (titleScan.quarantined.length) quarantined.push({ field: "title", lines: titleScan.quarantined.map((l) => l.slice(0, 240)) });
  const reportScan = scanForInjection(input.report);
  if (reportScan.quarantined.length) quarantined.push({ field: "report", lines: reportScan.quarantined.map((l) => l.slice(0, 240)) });
  const title = titleScan.quarantined.length ? "Pasted incident (title quarantined)" : input.title;
  const report = reportScan.clean;

  const parsed = parseLogs(input.logs);
  if (!parsed.entries.length) throw new IngestError("logs contain no parseable lines");

  // Timeline: lines without a timestamp inherit the previous one; leading ones take the first seen.
  const firstTs = parsed.entries.find((e) => e.ts)?.ts ?? (input.startedAt ? parseLeadingTs(input.startedAt)?.ts ?? null : null);
  if (!firstTs) throw new IngestError("no log line has a timestamp and no startedAt was given; Ledgerline will not invent a timeline");
  let inheritedTimestamps = 0;
  let last = firstTs;
  for (const e of parsed.entries) {
    if (e.ts) last = e.ts;
    else {
      e.ts = last;
      inheritedTimestamps++;
    }
  }
  if (inheritedTimestamps) warnings.push(`${inheritedTimestamps} log line(s) had no timestamp and inherited the previous line's`);

  const metricsParsed = parseMetrics(input.metrics ?? "");
  warnings.push(...metricsParsed.warnings);

  // Service: explicit field, then names seen in the data matched against the report, then conventions.
  const seen = new Set<string>();
  for (const e of parsed.entries) if (e.service) seen.add(e.service);
  for (const p of metricsParsed.points) if (p.service && SERVICE_NAME.test(p.service)) seen.add(p.service);
  const text = `${title} ${report}`;
  let service: string;
  let serviceSource: string;
  const fromReport = resolveService(text, [...seen]);
  if (input.service) {
    service = input.service;
    serviceSource = "given in the request";
  } else if (fromReport) {
    service = fromReport;
    serviceSource = seen.has(fromReport) ? "named in the report and present in the logs" : seen.size === 1 ? "the only service in the logs" : "naming convention in the report";
  } else {
    const errorCounts = new Map<string, number>();
    for (const e of parsed.entries) if (e.service && e.level === "ERROR") errorCounts.set(e.service, (errorCounts.get(e.service) ?? 0) + 1);
    const top = [...errorCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
    if (top) {
      service = top;
      serviceSource = "most ERROR lines in the logs";
    } else {
      service = slug(title) || "incident-service";
      serviceSource = "no service found in logs or report, derived from the title";
      warnings.push(`no service name found; using "${service}". Pass "service" to set it explicitly.`);
    }
  }

  const logs: LogLine[] = parsed.entries
    .map((e) => ({ ts: e.ts as string, service: e.service ?? service, level: e.level as Level, msg: e.msg.replace(/\s+/g, " ").trim() }))
    .sort((a, b) => a.ts.localeCompare(b.ts));
  if (!logs.some((l) => l.level === "ERROR")) warnings.push("no ERROR lines found; expect an inconclusive result that escalates to a human");

  const known = new Set([...seen, service]);
  const deployParse = parseDeployNotes(input.deployNotes ?? "", service, known);
  warnings.push(...deployParse.warnings);
  const { deploys, assigned } = assignDeployIds(deployParse.deploys);

  const metrics = buildSeries(metricsParsed.points, service);

  let startedAt: string;
  let startedAtSource: string;
  if (input.startedAt) {
    startedAt = parseLeadingTs(input.startedAt)?.ts as string;
    startedAtSource = "given in the request";
  } else {
    const firstError = logs.find((l) => l.level === "ERROR");
    startedAt = (firstError ?? logs[0]!).ts;
    startedAtSource = firstError ? "first ERROR log line" : "first log line";
  }
  for (const d of deploys) {
    const minutes = (Date.parse(startedAt) - Date.parse(d.ts)) / 60_000;
    if (minutes > 360) warnings.push(`deploy ${d.id} is ${Math.round(minutes)} minutes before the incident start, outside the default 6 hour lookback`);
  }

  const runbooks: Record<string, string> = input.runbook?.trim() ? { [service]: input.runbook.trim() } : {};
  const digestInput = { title: input.title, report: input.report, service: input.service ?? null, logs: input.logs, metrics: input.metrics ?? "", deployNotes: input.deployNotes ?? "", runbook: input.runbook ?? "", startedAt: input.startedAt ?? null };
  const scenarioId = `custom-${(await sha256Hex(canonicalJson(digestInput))).slice(0, 10)}`;

  const scenario: Scenario = { id: scenarioId, title, report, startedAt, logs, deploys, metrics, runbooks };
  const summary: IngestSummary = {
    scenarioId,
    service,
    serviceSource,
    startedAt,
    startedAtSource,
    logEntries: logs.length,
    continuationLines: parsed.continuationLines,
    inheritedTimestamps,
    inferredLevels: parsed.inferredLevels,
    deploys: deploys.length,
    assignedDeployIds: assigned,
    metricSeries: metrics.length,
    metricPoints: metrics.reduce((n, m) => n + m.points.length, 0),
    runbook: !!runbooks[service],
    quarantined,
    warnings,
  };
  // The catalog is derived from the data, so the planner always sees the resolved service.
  if (!serviceCatalog(scenario).includes(service)) scenario.runbooks[service] ??= "";
  return { scenario, summary };
}

import { z } from "zod";
import { stableArgs } from "./receipts";
import { TransientError } from "./resilience";
import type { Scenario } from "./scenarios";
import type { Fault, ToolArgs, ToolCall, ToolName } from "./types";

export class ToolInputError extends Error {
  override name = "ToolInputError";
}

export interface ToolContext {
  scenario: Scenario;
  faults: ReadonlySet<Fault>;
  /** Mutable per-run state, used by fault injection so a fault fires once. */
  state: Record<string, boolean>;
  attempt: number;
  signal: AbortSignal;
}

export interface ToolSpec<S extends z.ZodTypeAny = z.ZodTypeAny> {
  name: ToolName;
  description: string;
  args: S;
  argsHelp: string;
  run(args: z.infer<S>, ctx: ToolContext): Promise<string>;
}

const define = <S extends z.ZodTypeAny>(spec: ToolSpec<S>): ToolSpec<S> => spec;

const fmt = (n: number): string => (Number.isInteger(n) ? String(n) : n.toFixed(1));
const minutesBetween = (a: string, b: string): number => (Date.parse(b) - Date.parse(a)) / 60_000;

function median(values: number[]): number {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? (s[mid] as number) : ((s[mid - 1] as number) + (s[mid] as number)) / 2;
}

function hangUntilAbort(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(new TransientError("aborted")), { once: true });
  });
}

export const TOOLS: Record<ToolName, ToolSpec> = {
  search_logs: define({
    name: "search_logs",
    description: "Search service logs around the incident. Returns matching lines oldest first.",
    argsHelp: '{ "service"?: string, "level"?: "INFO"|"WARN"|"ERROR", "query"?: string, "limit"?: number (1-100) }',
    args: z.object({
      service: z.string().max(80).optional(),
      level: z.enum(["INFO", "WARN", "ERROR"]).optional(),
      query: z.string().max(100).optional(),
      limit: z.coerce.number().int().min(1).max(100).default(50),
    }),
    async run(args, ctx) {
      const q = args.query?.toLowerCase();
      const matched = ctx.scenario.logs.filter(
        (l) => (!args.service || l.service === args.service) && (!args.level || l.level === args.level) && (!q || l.msg.toLowerCase().includes(q)),
      );
      const shown = matched.slice(0, args.limit);
      return [`search_logs matched ${matched.length} lines (showing ${shown.length})`, ...shown.map((l) => `${l.ts} ${l.service} ${l.level} ${l.msg}`)].join("\n");
    },
  }),

  get_deploys: define({
    name: "get_deploys",
    description: "List deploys in the window before the incident start (and up to 60 minutes after).",
    argsHelp: '{ "service"?: string, "windowMinutes"?: number (1-1440) }',
    args: z.object({ service: z.string().max(80).optional(), windowMinutes: z.coerce.number().int().min(1).max(1440).default(240) }),
    async run(args, ctx) {
      const start = ctx.scenario.startedAt;
      const rows = ctx.scenario.deploys
        .filter((d) => (!args.service || d.service === args.service) && minutesBetween(d.ts, start) <= args.windowMinutes && minutesBetween(d.ts, start) >= -60)
        .sort((a, b) => a.ts.localeCompare(b.ts));
      const header = `deploys for ${args.service ?? "all services"} in the ${args.windowMinutes} minutes before ${start}:`;
      if (!rows.length) return header + "\nno deploys found";
      return [header, ...rows.map((d) => `${d.id} ${d.service} ${d.ts} by ${d.author} commit ${d.commit} "${d.message}"`)].join("\n");
    },
  }),

  get_config_diff: define({
    name: "get_config_diff",
    description: "Show the configuration diff shipped with a deploy.",
    argsHelp: '{ "deployId": string like "d-123" }',
    args: z.object({ deployId: z.string().regex(/^d-\d+$/, "deployId must look like d-123") }),
    async run(args, ctx) {
      const d = ctx.scenario.deploys.find((x) => x.id === args.deployId);
      if (!d) throw new ToolInputError(`unknown deploy ${args.deployId}`);
      return [`config diff for ${d.id} (${d.service}):`, ...(d.diff.length ? d.diff : ["(no config changes)"])].join("\n");
    },
  }),

  list_metrics: define({
    name: "list_metrics",
    description: "List the metrics recorded for a service.",
    argsHelp: '{ "service": string }',
    args: z.object({ service: z.string().min(1).max(80) }),
    async run(args, ctx) {
      const ms = ctx.scenario.metrics.filter((m) => m.service === args.service);
      if (!ms.length) return `no metrics registered for ${args.service}`;
      return [`metrics for ${args.service}:`, ...ms.map((m) => `- ${m.name} (${m.unit})`)].join("\n");
    },
  }),

  query_metric: define({
    name: "query_metric",
    description: "Fetch a metric series with a baseline/peak summary relative to the incident start.",
    argsHelp: '{ "name": string }',
    args: z.object({ name: z.string().min(1).max(80) }),
    async run(args, ctx) {
      if (ctx.faults.has("tool_timeout") && !ctx.state.timeoutFired) {
        ctx.state.timeoutFired = true;
        await hangUntilAbort(ctx.signal);
      }
      const m = ctx.scenario.metrics.find((x) => x.name === args.name);
      if (!m) throw new ToolInputError(`unknown metric ${args.name}`);
      const before = m.points.filter((p) => p.ts < ctx.scenario.startedAt).map((p) => p.value);
      const baseline = Math.round(median(before) * 10) / 10;
      const peak = m.points.reduce((best, p) => (p.value > best.value ? p : best), m.points[0] as { ts: string; value: number });
      const ratio = peak.value / Math.max(baseline, 0.1);
      return [
        `metric ${m.name} (${m.unit}) for ${m.service}, 1-minute points`,
        `summary: ${m.name} baseline=${fmt(baseline)} peak=${fmt(peak.value)} at ${peak.ts} ratio=${ratio.toFixed(1)}`,
        ...m.points.map((p) => `${p.ts} ${fmt(p.value)}`),
      ].join("\n");
    },
  }),

  read_runbook: define({
    name: "read_runbook",
    description: "Read the on-call runbook for a service.",
    argsHelp: '{ "service": string }',
    args: z.object({ service: z.string().min(1).max(80) }),
    async run(args, ctx) {
      const text = ctx.scenario.runbooks[args.service];
      return text ? `runbook for ${args.service}:\n${text}` : `no runbook found for ${args.service}`;
    },
  }),
};

export function toolKey(call: { tool: ToolName; args: ToolArgs }): string {
  return `${call.tool}:${stableArgs(call.args)}`;
}

export function toolCatalog(): { name: ToolName; description: string; args: string }[] {
  return Object.values(TOOLS).map((t) => ({ name: t.name, description: t.description, args: t.argsHelp }));
}

export type { ToolCall };

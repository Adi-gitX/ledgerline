import type { AgentName } from "../../src/core/types";
import { $, s } from "./dom";
import { AGENT_ORDER, graphLabel, type RunView } from "./model";

/**
 * The execution instrument. Seven stages on one trace line, the two real feedback loops drawn as
 * edges, and the receipt ledger as a rail underneath with one tick per receipt, wired to the stages
 * that write, cite and check it. The SVG is laid out at the container's own pixel width, so text is
 * never scaled; it is rebuilt from the view on every event, which keeps it a pure function of state.
 */

export const STAGE_LABEL: Record<AgentName, string> = {
  planner: "Planner",
  investigator: "Investigator",
  analyst: "Analyst",
  verifier: "Verifier",
  remediator: "Remediator",
  guardian: "Guardian",
  reporter: "Reporter",
};
export const STAGE_ROLE: Record<AgentName, string> = {
  planner: "scopes the work",
  investigator: "runs tools",
  analyst: "cites evidence",
  verifier: "checks quotes",
  remediator: "proposes fixes",
  guardian: "policy gate",
  reporter: "verified only",
};
export const STATE_WORD = { idle: "pending", active: "running", done: "done", warn: "done with retries", failed: "failed" } as const;

const MIN_W = 560;
const H = 214;
const LINE_Y = 60;
const RAIL_Y = 194;

let selected: AgentName | null = null;
let onSelect: (agent: AgentName | null) => void = () => {};
let last: RunView | null = null;
let lastRun: string | null = null;
const seen = new Map<AgentName, string>();
/** Looping animations take a negative delay so their phase survives the rebuild on every event. */
const phase = (periodMs: number) => `animation-delay:-${Math.round(performance.now() % periodMs)}ms`;

export function onStageSelect(fn: (agent: AgentName | null) => void): void {
  onSelect = fn;
}
export const selectedStage = (): AgentName | null => selected;
export function selectStage(agent: AgentName | null): void {
  selected = agent;
  onSelect(agent);
  if (last) renderGraph(last);
}

type Tick = "verified" | "rejected" | "plain";

/** How each receipt was used by the verifier: lime when a verified claim rests on it, red when a rejected one cited it. */
export function receiptUse(v: RunView): { ticks: { id: string; use: Tick }[]; missing: number } {
  const verified = new Set<string>();
  const rejected = new Set<string>();
  let missing = 0;
  for (const verdict of Object.values(v.verdicts)) {
    for (const c of verdict.checks) {
      if (!v.receipts[c.receiptId]) {
        missing++;
        continue;
      }
      if (verdict.status === "verified" && c.ok) verified.add(c.receiptId);
      else if (verdict.status !== "verified") rejected.add(c.receiptId);
    }
  }
  return { ticks: v.receiptOrder.map((id) => ({ id, use: verified.has(id) ? "verified" : rejected.has(id) ? "rejected" : "plain" })), missing };
}

type Part = { text: string; tone?: "warn" | "bad" | "wait" };

function stageMeta(v: RunView, a: AgentName): Part[] {
  const out: Part[] = [];
  if (v.nodeNotes[a]) out.push({ text: v.nodeNotes[a] });
  if (v.nodeWarnings[a]) out.push({ text: `${v.nodeWarnings[a]} ${v.nodeWarnings[a] === 1 ? "retry" : "retries"}`, tone: "warn" });
  return out;
}

/** Human outcome of the policy gate: from the report once it exists, which approvals update in place. */
function guardianOutcome(v: RunView): Part[] {
  const actions = v.report?.actions;
  const count = (state: string) => actions?.filter((x) => x.approval.state === state).length ?? 0;
  const out: Part[] = [];
  if (count("pending_approval")) out.push({ text: `${count("pending_approval")} awaiting approval`, tone: "wait" });
  if (count("approved")) out.push({ text: `${count("approved")} approved` });
  if (count("rejected")) out.push({ text: `${count("rejected")} declined` });
  return out;
}

/** Greedy word wrap to a character budget. */
function wrap(text: string, max: number): string[] {
  const out: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    if (line && line.length + 1 + word.length > max) {
      out.push(line);
      line = word;
    } else line = line ? `${line} ${word}` : word;
  }
  if (line) out.push(line);
  return out;
}

/** Packs comma-separated chunks onto as few lines as fit, wrapping any chunk that is too long by itself. */
function pack(chunks: string[], max: number): string[] {
  const out: string[] = [];
  let line = "";
  for (const chunk of chunks.flatMap((c) => wrap(c, max))) {
    if (line && line.length + 2 + chunk.length > max) {
      out.push(line);
      line = chunk;
    } else line = line ? `${line}, ${chunk}` : chunk;
  }
  if (line) out.push(line);
  return out;
}

/** Meta lines under a stage: each part, split at commas and wrapped to the column, gets its own line so columns never collide. */
function textRows(x: number, y: number, parts: Part[], cls: string, maxChars: number): SVGElement {
  const t = s("text", { x, y, "text-anchor": "middle", class: cls });
  let first = true;
  for (const p of parts)
    for (const line of pack(p.text.split(", "), maxChars)) {
      t.append(s("tspan", { x, dy: first ? 0 : 13, class: p.tone ?? "" }, line));
      first = false;
    }
  return t;
}

function marker(state: string, x: number, fresh: boolean): SVGElement {
  const g = s("g", { class: `mk mk-${state}`, transform: `translate(${x} ${LINE_Y})` });
  switch (state) {
    case "active":
      g.append(s("circle", { r: 11, class: "ring", style: phase(2000) }), s("circle", { r: 6, class: "core" }));
      break;
    case "done":
      g.append(s("circle", { r: 7, class: "core" }), s("path", { d: "M-3.2,0.2 L-0.8,2.6 L3.4,-2.4", class: `glyph${fresh ? " draw" : ""}`, pathLength: 1 }));
      break;
    case "warn":
      g.append(s("circle", { r: 7, class: "core" }), s("path", { d: "M0,-3.4 L0,0.8 M0,2.9 L0,3.1", class: "glyph" }));
      break;
    case "failed":
      g.append(s("circle", { r: 7, class: "core" }), s("path", { d: "M-2.6,-2.6 L2.6,2.6 M2.6,-2.6 L-2.6,2.6", class: "glyph" }));
      break;
    default:
      g.append(s("circle", { r: 6, class: "core" }));
  }
  return g;
}

/** An arc above the trace line from one stage back to an earlier one. */
function loop(x1: number, x2: number, lift: number, on: boolean, cls: string, title: string): SVGElement {
  const top = LINE_Y - lift;
  const d = `M${x1},${LINE_Y - 9} C${x1},${top} ${x2},${top} ${x2},${LINE_Y - 9}`;
  return s("path", { d, class: `loop ${cls}${on ? " on" : ""}`, "marker-end": `url(#${on ? `head-${cls}` : "head"})` }, s("title", {}, title));
}

export function renderGraph(v: RunView): void {
  last = v;
  const host = $("#graph");
  const W = Math.max(MIN_W, Math.round(host.clientWidth || MIN_W));
  const PAD = W < 720 ? 44 : 60;
  const step = (W - PAD * 2) / (AGENT_ORDER.length - 1);
  const X = (a: AgentName) => PAD + AGENT_ORDER.indexOf(a) * step;
  if (v.runId !== lastRun) {
    lastRun = v.runId;
    seen.clear();
  }

  const svg = s("svg", { width: W, height: H, viewBox: `0 0 ${W} ${H}`, class: "pipeline", role: "group", "aria-label": graphLabel(v) });
  const head = (id: string, cls: string) => s("marker", { id, viewBox: "0 0 8 8", refX: 6, refY: 4, markerWidth: 7, markerHeight: 7, orient: "auto" }, s("path", { d: "M0,0.5 L7,4 L0,7.5", class: `head ${cls}` }));
  svg.append(s("defs", {}, head("head", ""), head("head-follow", "follow"), head("head-revise", "revise")));

  if (selected) svg.append(s("rect", { x: X(selected) - step / 2 + 4, y: 34, width: step - 8, height: 128, rx: 4, class: "sel" }));

  // The trace line, segment by segment: lit once both ends have run.
  for (let i = 0; i < AGENT_ORDER.length - 1; i++) {
    const a = AGENT_ORDER[i] as AgentName;
    const b = AGENT_ORDER[i + 1] as AgentName;
    const lit = v.agents[a] !== "idle" && v.agents[b] !== "idle";
    svg.append(s("line", { x1: X(a) + 10, x2: X(b) - 10, y1: LINE_Y, y2: LINE_Y, class: `seg${lit ? " on" : ""}` }));
  }

  // Feedback loops are real edges: follow-up evidence requests and the verifier's revision round.
  svg.append(loop(X("analyst") - 6, X("investigator") + 6, 28, v.followUps > 0, "follow", v.followUps ? `The analyst asked for ${v.followUps} follow-up wave(s) of evidence` : "The analyst can ask the investigator for more evidence"));
  const rejected = Object.values(v.rejectedByRound).reduce((n, x) => n + x, 0);
  svg.append(loop(X("verifier") - 6, X("analyst") + 6, 28, rejected > 0, "revise", "Rejected claims go back to the analyst for a revision round"));
  svg.append(
    s("text", { x: (X("verifier") + X("analyst")) / 2, y: LINE_Y - 30, "text-anchor": "middle", class: `loop-label${rejected ? " warn" : ""}` }, rejected ? `${rejected} rejected, revised in round ${Math.max(2, v.rounds)}` : "rejects return"),
  );
  if (v.followUps) svg.append(s("text", { x: (X("analyst") + X("investigator")) / 2, y: LINE_Y - 30, "text-anchor": "middle", class: "loop-label" }, `${v.followUps} follow-up`));

  for (const a of AGENT_ORDER) {
    const x = X(a);
    const state = v.agents[a];
    const fresh = state === "done" && seen.get(a) !== "done";
    seen.set(a, state);
    const meta = stageMeta(v, a);
    const label = `${STAGE_LABEL[a]}, ${STATE_WORD[state]}${meta.length ? `. ${meta.map((m) => m.text).join(", ")}` : ""}`;
    const g = s("g", { class: `stage s-${state}${selected === a ? " is-sel" : ""}`, "data-agent": a, role: "button", tabindex: 0, "aria-pressed": String(selected === a), "aria-label": `${label}. Filters the trace to this stage.` });
    g.append(
      s("rect", { x: x - step / 2 + 4, y: 34, width: step - 8, height: 128, rx: 4, class: "hit" }),
      marker(state, x, fresh),
      s("text", { x, y: LINE_Y + 30, "text-anchor": "middle", class: "st-name" }, STAGE_LABEL[a]),
      s("text", { x, y: LINE_Y + 46, "text-anchor": "middle", class: "st-role" }, STAGE_ROLE[a]),
    );
    const rowsOut = [...meta, ...(a === "guardian" ? guardianOutcome(v) : [])];
    if (rowsOut.length) g.append(textRows(x, LINE_Y + 62, rowsOut, "st-meta", Math.max(10, Math.floor((step - 8) / 5.8))));
    g.addEventListener("click", () => selectStage(selected === a ? null : a));
    g.addEventListener("keydown", (e) => {
      const k = (e as KeyboardEvent).key;
      if (k === "Enter" || k === " ") {
        e.preventDefault();
        selectStage(selected === a ? null : a);
      } else if (k === "ArrowRight" || k === "ArrowLeft") {
        e.preventDefault();
        const i = AGENT_ORDER.indexOf(a) + (k === "ArrowRight" ? 1 : -1);
        const next = AGENT_ORDER[Math.max(0, Math.min(AGENT_ORDER.length - 1, i))] as AgentName;
        (host.querySelector(`[data-agent="${next}"]`) as SVGGElement | null)?.focus();
      } else if (k === "Escape" && selected) selectStage(null);
    });
    svg.append(g);
  }

  // The receipt ledger rail and the stages wired to it.
  const railFrom = X("investigator") - 30;
  const railTo = X("reporter") + 30;
  const { ticks, missing } = receiptUse(v);
  const on = ticks.length > 0;
  svg.append(
    s("text", { x: 4, y: RAIL_Y - 3, class: "rail-name" }, "Receipt ledger"),
    s("text", { x: 4, y: RAIL_Y + 13, class: "rail-count" }, `${ticks.length} ${ticks.length === 1 ? "receipt" : "receipts"}`),
    s("line", { x1: railFrom, x2: railTo, y1: RAIL_Y, y2: RAIL_Y, class: `rail${on ? " on" : ""}` }),
  );
  const wires: [AgentName, string][] = [
    ["investigator", "writes"],
    ["analyst", "cites"],
    ["verifier", "checks"],
    ["reporter", "cites"],
  ];
  for (const [a, verb] of wires) {
    const lit = on && v.agents[a] !== "idle";
    const top = LINE_Y + 104;
    svg.append(s("line", { x1: X(a), x2: X(a), y1: top, y2: RAIL_Y - 7, class: `wire${lit ? " on" : ""}` }), s("text", { x: X(a) + 6, y: RAIL_Y - 10, class: "wire-verb" }, verb));
  }
  const slots = Math.max(ticks.length + (missing ? 1 : 0), 16);
  const span = railTo - railFrom - 16;
  const at = (i: number) => railFrom + 8 + ((i + 0.5) / slots) * span;
  ticks.forEach((t, i) => {
    const note = t.use === "verified" ? ", cited by a verified claim" : t.use === "rejected" ? ", cited by a rejected claim" : "";
    svg.append(s("line", { x1: at(i), x2: at(i), y1: RAIL_Y - 5, y2: RAIL_Y + 5, class: `tick ${t.use}` }, s("title", {}, `${t.id}${note}`)));
  });
  if (missing) svg.append(s("rect", { x: at(ticks.length) - 3, y: RAIL_Y - 5, width: 6, height: 10, class: "tick-missing" }, s("title", {}, `${missing} citation(s) to a receipt that does not exist`)));
  const quarantined = v.counters.quarantined + v.inputQuarantined;
  const notes: string[] = [];
  if (missing) notes.push(`${missing} cited receipt${missing === 1 ? "" : "s"} missing`);
  if (quarantined) notes.push(`${quarantined} line${quarantined === 1 ? "" : "s"} quarantined`);
  if (notes.length) svg.append(s("text", { x: railTo, y: RAIL_Y + 18, "text-anchor": "end", class: "rail-note" }, notes.join(", ")));

  // Keep keyboard focus on the same stage across the rebuild.
  const focused = (document.activeElement as Element | null)?.closest?.(".stage")?.getAttribute("data-agent");
  host.replaceChildren(svg);
  if (focused) (host.querySelector(`[data-agent="${focused}"]`) as SVGGElement | null)?.focus();
}

/** Re-lays the instrument when its column changes width. */
export function watchGraphSize(): void {
  let w = 0;
  new ResizeObserver(([entry]) => {
    const next = Math.round(entry?.contentRect.width ?? 0);
    if (next && next !== w && last) {
      w = next;
      renderGraph(last);
    }
  }).observe($("#graph"));
}

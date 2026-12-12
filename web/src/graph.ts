import type { AgentName } from "../../src/core/types";
import { $, s } from "./dom";
import { AGENT_ORDER, graphLabel, type RunView } from "./model";

const LABELS: Record<AgentName, string> = {
  planner: "Planner",
  investigator: "Investigator",
  analyst: "Analyst",
  verifier: "Verifier",
  remediator: "Remediator",
  guardian: "Guardian",
  reporter: "Reporter",
};
const ROLE: Record<AgentName, string> = {
  planner: "scopes the incident",
  investigator: "runs tools in parallel",
  analyst: "cited hypotheses",
  verifier: "no LLM",
  remediator: "proposes fixes",
  guardian: "policy gate, no LLM",
  reporter: "verified only, no LLM",
};

const W = 116;
const H = 58;
const Y = 44;
const X = (i: number) => 70 + i * 140;
const cx = (a: AgentName) => X(AGENT_ORDER.indexOf(a));

const pillWidth = (text: string) => 10 + text.length * 7;

let lastRun: string | null = null;
const seen = new Map<AgentName, string>();
const phase = (periodMs: number) => `animation-delay:-${Math.round(performance.now() % periodMs)}ms`;

/** Lays pills out side by side, centered on x, so several badges never overlap. */
function pillRow(svg: SVGElement, x: number, y: number, pills: [string, string][]): void {
  const gap = 6;
  const total = pills.reduce((n, [t]) => n + pillWidth(t), 0) + gap * Math.max(0, pills.length - 1);
  let left = Math.min(x - total / 2, 976 - total);
  for (const [text, cls] of pills) {
    svg.append(pill(left + pillWidth(text) / 2, y, text, cls));
    left += pillWidth(text) + gap;
  }
}

function pill(x: number, y: number, text: string, cls: string): SVGElement {
  const w = pillWidth(text);
  const box = { x: x - w / 2, y: y - 9, width: w, height: 18, rx: 9 };
  // An opaque backing keeps edges that pass underneath from showing through the tinted fill.
  return s("g", { class: `pill ${cls}` }, s("rect", { ...box, class: "pill-bg" }), s("rect", box), s("text", { x, y: y + 4, "text-anchor": "middle" }, text));
}

/** Re-renders the whole graph from the view. Cheap (a few dozen nodes), and it keeps the SVG a pure function of state. */
export function renderGraph(v: RunView): void {
  const svg = s("svg", { viewBox: "0 0 980 196", class: "graph", role: "img", "aria-label": graphLabel(v) });
  svg.append(
    s(
      "defs",
      {},
      s("marker", { id: "arrow", viewBox: "0 0 10 10", refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: "auto-start-reverse" }, s("path", { d: "M0,0 L10,5 L0,10 z", class: "arrowhead" })),
      s("marker", { id: "arrow-warn", viewBox: "0 0 10 10", refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: "auto-start-reverse" }, s("path", { d: "M0,0 L10,5 L0,10 z", class: "arrowhead warn" })),
    ),
  );

  // Forward edges between consecutive agents.
  for (let i = 0; i < AGENT_ORDER.length - 1; i++) {
    const a = AGENT_ORDER[i] as AgentName;
    const b = AGENT_ORDER[i + 1] as AgentName;
    const lit = v.agents[a] !== "idle" && v.agents[b] !== "idle";
    svg.append(s("line", { x1: X(i) + W / 2, y1: Y + H / 2, x2: X(i + 1) - W / 2 - 2, y2: Y + H / 2, class: `edge${lit ? " on" : ""}`, "marker-end": "url(#arrow)" }));
  }

  // Analyst asks the investigator for follow-up evidence.
  const fx1 = cx("analyst") - 30;
  const fx2 = cx("investigator") + 30;
  svg.append(s("path", { d: `M${fx1},${Y} C${fx1 - 20},${Y - 34} ${fx2 + 20},${Y - 34} ${fx2},${Y}`, class: `edge arc${v.followUps ? " on" : ""}`, "marker-end": "url(#arrow)" }));
  if (v.followUps) svg.append(pill((fx1 + fx2) / 2, Y - 26, `${v.followUps} follow-up wave${v.followUps > 1 ? "s" : ""}`, "info"));

  // Verifier bounces rejected claims back to the analyst.
  const rejected = Object.values(v.rejectedByRound).reduce((a, b) => a + b, 0);
  const bx1 = cx("verifier") - 20;
  const bx2 = cx("analyst") + 20;
  const by = Y + H;
  svg.append(
    s("path", { d: `M${bx1},${by} C${bx1 - 10},${by + 44} ${bx2 + 10},${by + 44} ${bx2},${by + 2}`, class: `edge back${rejected ? " on" : ""}`, style: rejected ? phase(1000) : "", "marker-end": rejected ? "url(#arrow-warn)" : "url(#arrow)" }),
  );
  svg.append(pill((bx1 + bx2) / 2, by + 34, rejected ? `${rejected} rejected, revised in round ${Math.max(2, v.rounds)}` : "rejects go back", rejected ? "warn" : "muted"));

  // Receipt ledger hangs off the investigator.
  const lx = cx("investigator");
  const ledgerOn = v.receiptOrder.length > 0;
  svg.append(s("line", { x1: lx, y1: Y + H, x2: lx, y2: 148, class: `edge dashed${ledgerOn ? " on" : ""}` }));
  svg.append(
    s(
      "g",
      { class: `ledger${ledgerOn ? " on" : ""}` },
      s("title", {}, "Receipt ledger: every tool output stored under a sha-256 content id"),
      s("rect", { x: lx - 70, y: 148, width: 140, height: 40, rx: 8 }),
      s("text", { x: lx, y: 165, "text-anchor": "middle", class: "nl" }, "Receipt ledger"),
      s("text", { x: lx, y: 180, "text-anchor": "middle", class: "ns" }, `${v.receiptOrder.length} receipts, sha-256`),
    ),
  );
  const quarantined = v.counters.quarantined + v.inputQuarantined;
  if (quarantined) {
    const text = `${quarantined} quarantined`;
    svg.append(pill(lx + 78 + pillWidth(text) / 2, 168, text, "bad"));
  }

  // Agent nodes.
  if (v.runId !== lastRun) {
    lastRun = v.runId;
    seen.clear();
  }
  for (const a of AGENT_ORDER) {
    const x = cx(a);
    const state = v.agents[a];
    const dx = x - W / 2 + 12;
    const dy = Y + 14;
    // The SVG is rebuilt on every event, so looping animations take a negative delay that keeps
    // their phase continuous, and the check mark only draws itself on the render where it appears.
    const freshDone = state === "done" && seen.get(a) !== "done";
    seen.set(a, state);
    const marker =
      state === "done"
        ? s("path", { d: `M${dx - 4},${dy} l2.8,3 l5.2,-6`, class: `tick${freshDone ? " draw" : ""}`, pathLength: 1 })
        : s("circle", { cx: dx, cy: dy, r: 4, class: "dot", style: state === "active" ? phase(1000) : "" });
    const g = s(
      "g",
      { class: `gnode s-${state}`, "data-agent": a },
      s("title", {}, `${LABELS[a]}: ${ROLE[a]}. ${state}${v.nodeNotes[a] ? `. ${v.nodeNotes[a]}` : ""}`),
      s("rect", { x: x - W / 2, y: Y, width: W, height: H, rx: 10, class: "body" }),
      state === "active" ? s("rect", { x: x - W / 2, y: Y, width: W, height: H, rx: 10, class: "beam", pathLength: 100, style: phase(1800) }) : null,
      marker,
      s("text", { x: x + 4, y: Y + 19, "text-anchor": "middle", class: "nl" }, LABELS[a]),
      s("text", { x, y: Y + 35, "text-anchor": "middle", class: "nr" }, ROLE[a]),
      s("text", { x, y: Y + 50, "text-anchor": "middle", class: "ns" }, v.nodeNotes[a] || " "),
    );
    svg.append(g);
    if (v.nodeWarnings[a]) svg.append(pill(x + W / 2 - 14, Y - 2, `${v.nodeWarnings[a]} retry`, "warn"));
  }
  // Guardian outcome: human decisions come from the report once it exists (it is updated in
  // place when an operator approves or rejects), otherwise from the live policy events.
  const actions = v.report?.actions;
  const count = (state: string) => actions?.filter((a) => a.approval.state === state).length ?? 0;
  const pending = actions ? count("pending_approval") : v.policy.needs_approval;
  const guard: [string, string][] = [];
  if (pending) guard.push([`${pending} need approval`, "wait"]);
  if (count("approved")) guard.push([`${count("approved")} approved`, "info"]);
  if (count("rejected")) guard.push([`${count("rejected")} declined`, "muted"]);
  if (v.policy.blocked) guard.push([`${v.policy.blocked} blocked`, "bad"]);
  pillRow(svg, cx("guardian"), Y + H + 14, guard);

  $("#graph").replaceChildren(svg);
}

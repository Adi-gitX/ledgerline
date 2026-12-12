import "./styles.css";
import type { AgentName, EvidenceCheck, Fault, Report, RunEvent, ToolArgs } from "../../src/core/types";

type Child = Node | string | null | undefined | false;
function h(tag: string, attrs: Record<string, string> = {}, ...children: Child[]): HTMLElement {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") el.className = v;
    else el.setAttribute(k, v);
  }
  for (const c of children) if (c !== null && c !== undefined && c !== false) el.append(typeof c === "string" ? document.createTextNode(c) : c);
  return el;
}
const $ = <T extends HTMLElement = HTMLElement>(sel: string): T => document.querySelector(sel) as T;

const AGENTS: { id: AgentName; label: string; desc: string }[] = [
  { id: "planner", label: "Planner", desc: "Scopes the incident" },
  { id: "investigator", label: "Investigator", desc: "Runs tools in parallel" },
  { id: "analyst", label: "Analyst", desc: "Cited hypotheses" },
  { id: "verifier", label: "Verifier", desc: "Deterministic checks" },
  { id: "remediator", label: "Remediator", desc: "Proposes fixes" },
  { id: "guardian", label: "Guardian", desc: "Policy gate" },
  { id: "reporter", label: "Reporter", desc: "Verified-only report" },
];

const FAULT_INFO: Record<Fault, { label: string; desc: string }> = {
  hallucinated_citation: { label: "Hallucinated citation", desc: "Analyst adds a quote and a number that exist in no receipt. Expect rejection and a revision round." },
  malformed_output: { label: "Malformed model output", desc: "First analyst reply is truncated JSON. Expect a schema repair retry." },
  tool_timeout: { label: "Tool timeout", desc: "First metric query hangs past its deadline. Expect timeout, backoff, retry." },
  rate_limit: { label: "Provider 429", desc: "First model call is rate limited. Expect Retry-After backoff." },
  unsafe_action: { label: "Unsafe action", desc: "Remediator suggests DROP TABLE. Expect the guardian to block it." },
};

interface ScenarioInfo { id: string; title: string; report: string; startedAt: string }
interface ReceiptView { id: string; tool: string; args: ToolArgs; output: string; quarantined: number }

const state = {
  scenarios: [] as ScenarioInfo[],
  selected: "",
  faults: new Set<Fault>(),
  source: null as EventSource | null,
  running: false,
  receipts: new Map<string, ReceiptView>(),
  agentState: new Map<AgentName, string>(),
  active: null as AgentName | null,
  counters: { tools: 0, cached: 0, retries: 0, repairs: 0, quarantined: 0, rejected: 0, blocked: 0 },
  report: null as Report | null,
  startedAt: 0,
};

async function init(): Promise<void> {
  try {
    const [config, scenarios] = await Promise.all([
      fetch("/api/config").then((r) => r.json() as Promise<{ mode: string; model: string; faults: Fault[] }>),
      fetch("/api/scenarios").then((r) => r.json() as Promise<ScenarioInfo[]>),
    ]);
    const mode = $("#mode");
    if (config.mode === "llm") {
      mode.textContent = `Live LLM: ${config.model}`;
      mode.className = "mode live";
      $("#foot").textContent = "Live mode: planner, investigator, analyst and remediator steps call the configured LLM. Verification, policy and reporting stay deterministic.";
    } else {
      mode.textContent = "Simulation mode: deterministic heuristics, no LLM calls";
      mode.className = "mode sim";
      $("#foot").textContent =
        "Simulation mode is on because no LLM_API_KEY is configured. The reasoning steps come from deterministic heuristics, not a model. Tool calls, receipts, verification, retries and policy checks are the real production code paths running on bundled incident data.";
    }
    state.scenarios = scenarios;
    state.selected = scenarios[0]?.id ?? "";
    renderScenarios();
    renderFaults(config.faults);
    renderPipeline();
    renderCounters();
  } catch (e) {
    $("#mode").textContent = "API unreachable";
    $("#mode").className = "mode err";
  }
  $("#run").addEventListener("click", () => (state.running ? stop("Stopped by you") : start()));
}

function renderScenarios(): void {
  const box = $("#scenarios");
  box.replaceChildren(
    ...state.scenarios.map((s) => {
      const b = h("button", { class: "scenario" + (s.id === state.selected ? " on" : "") }, h("strong", {}, s.title), h("span", {}, s.id));
      b.addEventListener("click", () => {
        if (state.running) return;
        state.selected = s.id;
        renderScenarios();
      });
      return b;
    }),
  );
  $("#incident").textContent = state.scenarios.find((s) => s.id === state.selected)?.report ?? "";
}

function renderFaults(faults: Fault[]): void {
  $("#faults").replaceChildren(
    ...faults.map((f) => {
      const input = h("input", { type: "checkbox", value: f }) as HTMLInputElement;
      input.addEventListener("change", () => (input.checked ? state.faults.add(f) : state.faults.delete(f)));
      return h("label", { class: "fault" }, input, h("div", {}, h("strong", {}, FAULT_INFO[f]?.label ?? f), h("small", {}, FAULT_INFO[f]?.desc ?? "")));
    }),
  );
}

function renderPipeline(): void {
  $("#pipeline").replaceChildren(
    ...AGENTS.flatMap((a, i) => {
      const node = h("div", { class: `node ${state.agentState.get(a.id) ?? "idle"}`, "data-agent": a.id }, h("div", { class: "dot" }), h("strong", {}, a.label), h("small", {}, a.desc));
      return i < AGENTS.length - 1 ? [node, h("div", { class: "arrow" }, "")] : [node];
    }),
  );
}

function renderCounters(): void {
  const c = state.counters;
  const item = (label: string, value: number, cls = "") => h("div", { class: "counter " + cls }, h("b", {}, String(value)), h("span", {}, label));
  $("#counters").replaceChildren(
    item("tool calls", c.tools),
    item("cache hits", c.cached),
    item("retries", c.retries, c.retries ? "warn" : ""),
    item("schema repairs", c.repairs, c.repairs ? "warn" : ""),
    item("quarantined lines", c.quarantined, c.quarantined ? "bad" : ""),
    item("claims rejected", c.rejected, c.rejected ? "warn" : ""),
    item("actions blocked", c.blocked, c.blocked ? "bad" : ""),
  );
}

function setAgent(agent: AgentName, status: string): void {
  if (state.active && state.active !== agent && state.agentState.get(state.active) === "active") state.agentState.set(state.active, "done");
  state.agentState.set(agent, status);
  if (status === "active") state.active = agent;
  renderPipeline();
}

function start(): void {
  if (!state.selected) return;
  state.running = true;
  state.receipts.clear();
  state.agentState.clear();
  state.active = null;
  state.report = null;
  state.counters = { tools: 0, cached: 0, retries: 0, repairs: 0, quarantined: 0, rejected: 0, blocked: 0 };
  state.startedAt = performance.now();
  $("#trace").replaceChildren();
  $("#receipts").replaceChildren();
  $("#result").replaceChildren(h("p", { class: "muted" }, "Running..."));
  $("#run").textContent = "Stop";
  $("#run").classList.add("stop");
  renderPipeline();
  renderCounters();
  const params = new URLSearchParams({ scenario: state.selected });
  if (state.faults.size) params.set("faults", [...state.faults].join(","));
  if (!($("#pace") as HTMLInputElement).checked) params.set("pace", "0");
  const es = new EventSource(`/api/runs/stream?${params.toString()}`);
  state.source = es;
  es.addEventListener("run", (m) => handle(JSON.parse((m as MessageEvent<string>).data) as RunEvent));
  es.onerror = () => {
    if (state.running) stop("Stream closed before the run finished");
  };
}

function stop(reason?: string): void {
  state.source?.close();
  state.source = null;
  if (reason && state.running) trace("sys", "warn", reason);
  state.running = false;
  $("#run").textContent = "Run triage";
  $("#run").classList.remove("stop");
}

function trace(agent: string, kind: string, title: string, ...body: Child[]): HTMLElement {
  const li = h(
    "li",
    { class: `ev ${kind}` },
    h("div", { class: "ev-head" }, h("span", { class: `badge a-${agent}` }, agent), h("span", { class: "ev-title" }, title)),
    ...body,
  );
  const list = $("#trace");
  list.append(li);
  list.scrollTop = list.scrollHeight;
  return li;
}

const fmtArgs = (args: ToolArgs): string =>
  Object.entries(args)
    .map(([k, v]) => `${k}=${v}`)
    .join(", ");

function details(summary: string, content: string): HTMLElement {
  return h("details", {}, h("summary", {}, summary), h("pre", {}, content));
}

function checkList(checks: EvidenceCheck[]): HTMLElement {
  return h(
    "ul",
    { class: "checks" },
    ...checks.map((c) =>
      h(
        "li",
        { class: c.ok ? "ok" : "bad" },
        h("span", { class: "mark" }, c.ok ? "pass" : "fail"),
        citeButton(c.receiptId, c.quote),
        h("q", {}, c.quote.length > 140 ? c.quote.slice(0, 140) + "..." : c.quote),
        c.reason ? h("em", {}, c.reason) : null,
      ),
    ),
  );
}

function citeButton(id: string, quote: string): HTMLElement {
  const b = h("button", { class: "cite" }, id);
  b.addEventListener("click", () => focusReceipt(id, quote));
  return b;
}

function handle(e: RunEvent): void {
  switch (e.type) {
    case "run.started":
      $("#run-id").textContent = `${e.runId} | ${e.mode === "llm" ? e.model : "simulation"}`;
      trace("sys", "info", `Run started on "${e.title}"${e.faults.length ? `, injected faults: ${e.faults.join(", ")}` : ""}`);
      break;
    case "agent.started":
      setAgent(e.agent, "active");
      trace(e.agent, "agent", e.round ? `${e.note} (round ${e.round})` : e.note);
      break;
    case "agent.output":
      trace(e.agent, "out", e.summary, details("structured output", JSON.stringify(e.data, null, 2)));
      break;
    case "tool.call":
      trace(e.agent, "tool", `call ${e.tool}(${fmtArgs(e.args)})`, e.why ? h("div", { class: "why" }, e.why) : null);
      break;
    case "tool.result": {
      state.counters[e.cached ? "cached" : "tools"]++;
      if (!state.receipts.has(e.receiptId)) {
        const view = { id: e.receiptId, tool: e.tool, args: {}, output: e.output, quarantined: e.quarantined };
        state.receipts.set(e.receiptId, view);
        addReceipt(view);
      }
      const meta = e.cached ? "served from cache" : `${e.lines} lines, ${e.durationMs} ms, attempt ${e.attempts}`;
      trace(e.agent, "result", `${e.tool} returned receipt ${e.receiptId} (${meta})`);
      break;
    }
    case "tool.error":
      trace(e.agent, "bad", `${e.tool} failed: ${e.error}`);
      break;
    case "retry":
      state.counters.retries++;
      trace(e.scope === "tool" ? "investigator" : "sys", "warn", `${e.scope} retry #${e.attempt} for ${e.label} in ${e.delayMs} ms: ${e.error}`);
      break;
    case "model.repair":
      state.counters.repairs++;
      trace(e.agent, "warn", `Schema repair attempt ${e.attempt} for ${e.task}`, h("div", { class: "why" }, e.feedback));
      break;
    case "guard.quarantine":
      state.counters.quarantined += e.lines.length;
      trace("guardian", "bad", `Quarantined ${e.lines.length} line(s) of ${e.tool} output as possible prompt injection`, h("pre", { class: "danger" }, e.lines.join("\n")));
      break;
    case "verify.result": {
      if (e.status !== "verified") state.counters.rejected++;
      if (e.status === "rejected") setAgent("verifier", "warn");
      const li = trace("verifier", e.status === "verified" ? "good" : e.status === "rejected" ? "bad" : "warn", `${e.hypothesisId} ${e.status.toUpperCase()}: ${e.claim}`);
      li.append(checkList(e.checks));
      if (e.notes.length) li.append(h("ul", { class: "notes" }, ...e.notes.map((n) => h("li", {}, n))));
      break;
    }
    case "policy.decision":
      if (e.decision === "blocked") state.counters.blocked++;
      trace("guardian", e.decision === "blocked" ? "bad" : e.decision === "auto" ? "good" : "warn", `${e.decision.replace("_", " ")} [${e.risk}] ${e.action.kind} ${e.action.target}`, h("div", { class: "why" }, `${e.action.detail}. Policy: ${e.reasons.join("; ")}`));
      break;
    case "run.completed":
      for (const a of AGENTS) if (state.agentState.get(a.id) === "active") state.agentState.set(a.id, "done");
      renderPipeline();
      state.report = e.report;
      trace("sys", "good", `Run completed in ${e.report.stats.durationMs} ms with status: ${e.report.status.replaceAll("_", " ")}`);
      renderReport(e.report);
      stop();
      break;
    case "run.failed":
      trace("sys", "bad", `Run failed: ${e.error}`);
      $("#result").replaceChildren(h("p", { class: "error" }, e.error));
      stop();
      break;
  }
  renderCounters();
}

function addReceipt(r: ReceiptView): void {
  const pre = h("pre", {}, r.output);
  const card = h(
    "div",
    { class: "receipt", id: `rcpt-${r.id}` },
    h("div", { class: "rh" }, h("code", {}, r.id), h("span", { class: "tool" }, r.tool), r.quarantined ? h("span", { class: "q" }, `${r.quarantined} quarantined`) : null),
    pre,
  );
  card.addEventListener("click", () => card.classList.toggle("open"));
  $("#receipts").append(card);
}

function focusReceipt(id: string, quote: string): void {
  const card = document.getElementById(`rcpt-${id}`);
  const r = state.receipts.get(id);
  if (!card) {
    alert(`Receipt ${id} does not exist in the ledger. That is exactly why the verifier rejected it.`);
    return;
  }
  const pre = card.querySelector("pre");
  if (pre && r) {
    const idx = r.output.indexOf(quote);
    if (idx >= 0) pre.replaceChildren(r.output.slice(0, idx), h("mark", {}, quote), r.output.slice(idx + quote.length));
    else pre.replaceChildren(r.output);
  }
  card.classList.add("open", "flash");
  card.scrollIntoView({ behavior: "smooth", block: "center" });
  card.querySelector("mark")?.scrollIntoView({ behavior: "smooth", block: "center" });
  setTimeout(() => card.classList.remove("flash"), 1600);
}

function download(name: string, type: string, content: string): void {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const a = h("a", { href: url, download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function renderReport(r: Report): void {
  const box = $("#result");
  const parts: Child[] = [];
  if (r.rootCause) {
    const rc = r.rootCause;
    parts.push(
      h(
        "div",
        { class: "rootcause" },
        h("div", { class: "rc-top" }, h("span", { class: "chip ok" }, "verified root cause"), h("span", { class: "chip" }, rc.category.replaceAll("_", " ")), h("span", { class: "chip" }, `evidence score ${rc.score}`)),
        h("p", {}, rc.claim),
        h("div", { class: "label" }, "Citations (click to open the receipt)"),
        h("ul", { class: "cites" }, ...rc.citations.map((c) => h("li", {}, citeButton(c.receiptId, c.quote), h("span", { class: "tool" }, c.tool), h("q", {}, c.quote)))),
      ),
    );
  } else {
    parts.push(h("div", { class: "rootcause none" }, h("span", { class: "chip bad" }, "inconclusive"), h("p", {}, "No claim survived verification, so nothing was auto-remediated. The run escalates to a human with the full ledger.")));
  }
  if (r.rejected.length) {
    parts.push(
      h(
        "details",
        { class: "rejected" },
        h("summary", {}, `${r.rejected.length} rejected or unsupported claim(s)`),
        ...r.rejected.map((x) => h("div", { class: "rej" }, h("span", { class: "chip " + (x.status === "rejected" ? "bad" : "warn") }, `${x.status}, round ${x.round}`), h("p", {}, x.claim), h("ul", {}, ...x.reasons.map((y) => h("li", {}, y))))),
      ),
    );
  }
  const table = h("table", { class: "actions" }, h("thead", {}, h("tr", {}, h("th", {}, "Action"), h("th", {}, "Target / detail"), h("th", {}, "Decision"))));
  const tbody = h("tbody");
  for (const a of r.actions) {
    const decision = h("td", {}, h("span", { class: `chip d-${a.policy.decision}` }, a.policy.decision.replace("_", " ")), h("small", {}, a.policy.reasons.join("; ")));
    if (a.policy.decision === "needs_approval") {
      const approve = h("button", { class: "mini ok" }, "Approve");
      const deny = h("button", { class: "mini bad" }, "Reject");
      const settle = (label: string) => decision.replaceChildren(h("span", { class: "chip " + (label === "approved" ? "ok" : "bad") }, `${label} (recorded in this browser only)`));
      approve.addEventListener("click", () => settle("approved"));
      deny.addEventListener("click", () => settle("rejected"));
      decision.append(h("div", { class: "approve" }, approve, deny));
    }
    tbody.append(h("tr", {}, h("td", {}, h("code", {}, a.action.kind)), h("td", {}, h("strong", {}, a.action.target), h("small", {}, a.action.detail)), decision));
  }
  table.append(tbody);
  parts.push(h("div", { class: "label" }, "Proposed actions after policy"), table);
  const s = r.stats;
  parts.push(
    h(
      "div",
      { class: "stats" },
      ...[
        ["tool calls", s.toolCalls],
        ["model calls", s.modelCalls],
        ["analyst rounds", s.rounds],
        ["retries", s.toolRetries + s.modelRetries],
        ["schema repairs", s.modelRepairs],
        ["wall time ms", s.durationMs],
      ].map(([k, v]) => h("div", {}, h("b", {}, String(v)), h("span", {}, String(k)))),
    ),
  );
  const md = h("button", { class: "mini" }, "Download postmortem (.md)");
  md.addEventListener("click", () => download(`${r.runId}.md`, "text/markdown", r.markdown));
  const js = h("button", { class: "mini" }, "Download report (.json)");
  js.addEventListener("click", () => download(`${r.runId}.json`, "application/json", JSON.stringify(r, null, 2)));
  parts.push(h("div", { class: "downloads" }, md, js));
  box.replaceChildren(...parts.filter((p): p is Node | string => !!p));
}

void init();

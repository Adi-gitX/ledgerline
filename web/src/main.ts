import "./styles.css";
import type { AgentName, Fault, Report, RunEvent } from "../../src/core/types";
import { api, ApiError, type AppConfig, type PublicRun, type ScenarioInfo, streamRun } from "./api";
import { byokActive, onByokChange, renderByok } from "./byok";
import { customFields, customPayload, loadSample, onCustomValidity, renderCustom } from "./custom";
import { $, h } from "./dom";
import { evidenceFilter, onEvidenceFilter, renderEvidence, resetEvidence, setEvidenceFilter } from "./evidence";
import { onStageSelect, renderGraph, selectedStage, selectStage, STAGE_LABEL, STAGE_ROLE, STATE_WORD, watchGraphSize } from "./graph";
import { icon } from "./icons";
import { initInspector, setInspectorTab } from "./inspector";
import { filterLedger, focusReceipt, ledgerCounts, renderLedger, resetLedger } from "./ledger";
import { AGENT_ORDER, applyEvent, createView, type RunView } from "./model";
import { clearResult, failedResult, idleResult, loadingResult, onRunUpdated, showResult, updateResultContext } from "./result";
import { initRunsDrawer, onOpenRun, refreshRuns } from "./runs";
import { markLiveStart, renderStatus } from "./status";
import { renderTelemetry } from "./telemetry";
import { fmtMs, renderTimeline } from "./timeline";
import { eventsFor, initTraceTools, onCite, onTraceAgent, renderTrace, resetTrace, setAgentFilter, setTraceToolsVisible, traceNotice } from "./trace";

const FAULT_INFO: Record<Fault, { label: string; desc: string }> = {
  hallucinated_citation: { label: "Hallucinated citation", desc: "The analyst adds a quote and a number that exist in no receipt. Expect a rejection and a revision round." },
  malformed_output: { label: "Malformed model output", desc: "The first analyst reply is truncated JSON. Expect a schema repair retry." },
  tool_timeout: { label: "Tool timeout", desc: "The first metric query hangs past its deadline. Expect a timeout, backoff and retry." },
  rate_limit: { label: "Provider 429", desc: "The first model call is rate limited. Expect a Retry-After backoff." },
  unsafe_action: { label: "Unsafe action", desc: "The remediator suggests DROP TABLE. Expect the guardian to block it, and a 409 if anyone tries to approve it." },
};

const IDLE_TRACE = "Pick an incident and press Run investigation. Every event the agents emit streams here in order: plans, tool calls, receipts, verdicts and policy decisions.";

const ui = {
  config: null as AppConfig | null,
  scenarios: [] as ScenarioInfo[],
  selected: "",
  tab: "bundled" as "bundled" | "custom",
  customOk: false,
  customReason: "",
  faults: new Set<Fault>(),
  controller: null as AbortController | null,
  replayTimer: 0,
  view: createView(),
  panel: "trace" as "trace" | "timeline",
};

/** Every state change goes through here: model first, then each panel re-renders from it. */
function paint(): void {
  const v = ui.view;
  renderGraph(v);
  renderTelemetry(v);
  renderTrace(v);
  renderLedger(v);
  renderEvidence(v, evidenceFilter() ? ledgerCounts() : undefined);
  renderStatus(v, !!ui.controller);
  renderApprovals(v);
  renderContext(v);
  renderStageDetail(v);
  updateResultContext(v.verdicts, v.receipts);
  $("#evidence-count").textContent = v.receiptOrder.length ? String(v.receiptOrder.length) : "";
  if (ui.panel === "timeline") renderTimeline(v);
}

/** Toolbar request: how many proposed actions wait on a person, and a way to get to them. */
function renderApprovals(v: RunView): void {
  const pill = $("#approvals-pill");
  const actions = v.report?.actions ?? [];
  const pending = actions.filter((a) => a.approval.state === "pending_approval").length;
  pill.hidden = !pending;
  if (pending) pill.replaceChildren(icon("gate", 13), `${pending} awaiting approval`);
  const count = $("#actions-count");
  count.textContent = pending ? String(pending) : actions.length ? String(actions.length) : "";
  count.className = `count${pending ? " wait" : ""}`;
}

function goToApprovals(): void {
  setInspectorTab("actions", { reveal: true });
  requestAnimationFrame(() => {
    const operator = document.getElementById("operator") as HTMLInputElement | null;
    (operator && !operator.value ? operator : document.querySelector<HTMLButtonElement>("#approvals .btn.approve"))?.focus();
  });
}

function incidentTitle(): string {
  if (ui.view.title) return ui.view.title;
  if (ui.tab === "custom") return customFields().title?.value.trim() || "Pasted incident";
  return ui.scenarios.find((s) => s.id === ui.selected)?.title ?? "";
}

function renderContext(v: RunView): void {
  const title = $("#ctx-incident");
  const text = incidentTitle();
  title.textContent = text || "No incident selected";
  title.className = `ctx-title${text ? "" : " empty"}`;
  title.title = text;
  $("#ctx-id").textContent = v.runId ?? "";
}

/** Summary of the selected stage, from the same view the pipeline draws. */
function renderStageDetail(v: RunView): void {
  const box = $("#stage-detail");
  const a = selectedStage();
  $("#stage-hint").textContent = a ? `Trace filtered to the ${a}.` : "Select a stage to filter the trace to it.";
  if (!a) {
    box.hidden = true;
    box.replaceChildren();
    return;
  }
  const spans = v.timeline.agents.filter((s) => s.agent === a);
  const spent = spans.reduce((n, s) => n + ((s.end ?? v.timeline.elapsed) - s.start), 0);
  const state = v.agents[a];
  const facts: [string, string][] = [];
  if (spans.length) facts.push([fmtMs(spent), spans.length > 1 ? `over ${spans.length} passes` : "on the clock"]);
  facts.push([String(eventsFor(v, a)), "events"]);
  if (v.nodeNotes[a]) facts.push([v.nodeNotes[a], ""]);
  if (v.nodeWarnings[a]) facts.push([String(v.nodeWarnings[a]), v.nodeWarnings[a] === 1 ? "retry" : "retries"]);
  const clear = h("button", { class: "btn-line small", type: "button" }, icon("close", 12), "Clear");
  clear.addEventListener("click", () => selectStage(null));
  box.hidden = false;
  box.replaceChildren(
    h(
      "div",
      {},
      h("div", { class: "sd-title" }, h("strong", {}, STAGE_LABEL[a]), h("span", {}, STAGE_ROLE[a]), h("span", { class: `state-word ${state}` }, STATE_WORD[state])),
      h("ul", { class: "sd-facts" }, ...facts.map(([n, l]) => h("li", {}, h("b", {}, n), l ? ` ${l}` : ""))),
    ),
    clear,
  );
}

function reset(): void {
  window.clearTimeout(ui.replayTimer);
  ui.view = createView();
  resetTrace();
  resetLedger();
  resetEvidence();
  paint();
}

function setPanel(panel: "trace" | "timeline"): void {
  ui.panel = panel;
  for (const p of ["trace", "timeline"] as const) {
    const btn = $(`#view-${p}`);
    btn.setAttribute("aria-selected", String(p === panel));
    btn.tabIndex = p === panel ? 0 : -1;
    $(`#${p}`).hidden = p !== panel;
  }
  setTraceToolsVisible(panel === "trace");
  if (panel === "timeline") renderTimeline(ui.view);
}

function renderMode(): void {
  const mode = $("#mode");
  const byok = byokActive();
  const cfg = ui.config;
  const live = (model: string, note: string) => {
    mode.replaceChildren(h("span", { class: "dot", "aria-hidden": "true" }), "Live", h("span", { class: "model", translate: "no" }, model));
    mode.className = "mode live";
    mode.title = note;
  };
  if (byok) live(byok.model, "Runs call a model with the key you supplied in this tab.");
  else if (cfg?.mode === "llm") live(cfg.model, "Runs call the server's configured model.");
  else if (cfg) {
    mode.replaceChildren(icon("sim", 14), "Simulation");
    mode.className = "mode sim";
    mode.title = "Deterministic heuristics stand in for the model. Tools, receipts, verification, retries and policy are the real code.";
  }
  $("#foot").textContent =
    byok || cfg?.mode === "llm"
      ? "Live mode: the planner, investigator, analyst and remediator call a model. Verification, policy and reporting stay deterministic code."
      : "Simulation mode: the reasoning steps come from deterministic heuristics, not a model. Tool calls, receipts, verification, retries and policy checks are the real code paths. Add your own key above to use a model.";
}

function renderScenarios(): void {
  const busy = !!ui.controller;
  $("#scenarios").replaceChildren(
    ...ui.scenarios.map((s) => {
      const on = s.id === ui.selected;
      const b = h("button", { class: "incident", type: "button", "aria-pressed": String(on), disabled: busy }, h("strong", {}, s.title), h("code", { translate: "no" }, s.id));
      b.addEventListener("click", () => {
        if (ui.controller) return;
        ui.selected = s.id;
        renderScenarios();
        renderContext(ui.view);
      });
      return b;
    }),
  );
  $("#incident").textContent = ui.scenarios.find((s) => s.id === ui.selected)?.report ?? "";
}

function renderFaults(faults: Fault[]): void {
  $("#faults").replaceChildren(
    ...faults.map((f) => {
      const input = h("input", { type: "checkbox", class: "switch", value: f, "aria-describedby": `fault-${f}` }) as HTMLInputElement;
      const row = h("label", { class: "switch-row" }, h("span", {}, h("strong", {}, FAULT_INFO[f]?.label ?? f), h("small", { id: `fault-${f}` }, FAULT_INFO[f]?.desc ?? "")), input);
      input.addEventListener("change", () => {
        if (input.checked) ui.faults.add(f);
        else ui.faults.delete(f);
        row.classList.toggle("on", input.checked);
      });
      return row;
    }),
  );
}

function setBusy(): void {
  const busy = !!ui.controller;
  for (const input of document.querySelectorAll<HTMLInputElement>("#faults input")) input.disabled = busy;
  for (const b of document.querySelectorAll<HTMLButtonElement>("#scenarios .incident")) b.disabled = busy;
}

function setTab(tab: "bundled" | "custom"): void {
  ui.tab = tab;
  for (const t of ["bundled", "custom"] as const) {
    const btn = $(`#tab-${t}`);
    btn.setAttribute("aria-selected", String(t === tab));
    btn.tabIndex = t === tab ? 0 : -1;
    $(`#pane-${t}`).hidden = t !== tab;
  }
  updateRunButton();
  renderContext(ui.view);
}

function updateRunButton(): void {
  const run = $("#run") as HTMLButtonElement;
  const why = $("#run-why");
  setBusy();
  if (ui.controller) {
    run.replaceChildren(icon("stop", 14), "Stop run");
    run.classList.add("stop");
    run.disabled = false;
    why.textContent = "";
    return;
  }
  run.classList.remove("stop");
  run.replaceChildren(icon("play", 14), ui.tab === "custom" ? "Investigate this incident" : "Run investigation");
  const blocked = ui.tab === "custom" ? !ui.customOk : !ui.selected;
  run.disabled = blocked;
  why.textContent = ui.tab === "custom" && !ui.customOk ? ui.customReason : "";
}

function finishStream(): void {
  ui.controller = null;
  updateRunButton();
  renderStatus(ui.view, false);
  renderApprovals(ui.view);
  const v = ui.view;
  if (v.report && v.runId) showResult({ runId: v.runId, report: v.report, audit: [], integrity: { ledgerRoot: v.report.ledgerRoot, auditHead: v.report.auditHead, valid: true }, verdicts: v.verdicts, receipts: v.receipts });
  else if (v.error) failedResult("The run failed", v.error);
  if (v.runId) history.replaceState(null, "", `?run=${v.runId}`);
  void refreshRuns();
}

async function start(): Promise<void> {
  if (ui.controller) return;
  const pace = ($("#pace") as HTMLInputElement).checked ? undefined : 0;
  const faults = [...ui.faults];
  const custom = ui.tab === "custom";
  if (!custom && !ui.selected) return;
  if (selectedStage()) selectStage(null);
  reset();
  loadingResult("The agents are working. The conclusion appears once the reporter finishes, with verified claims only.");
  setInspectorTab("conclusion");
  ui.controller = new AbortController();
  markLiveStart();
  updateRunButton();
  const path = custom ? "/api/runs/custom/stream" : "/api/runs/stream";
  const body = custom ? { ...customPayload(), faults, ...(pace === 0 ? { pace } : {}) } : { scenario: ui.selected, faults, ...(pace === 0 ? { pace } : {}) };
  try {
    await streamRun(
      path,
      body,
      (e: RunEvent) => {
        applyEvent(ui.view, e);
        paint();
      },
      ui.controller.signal,
    );
  } catch (e) {
    if (e instanceof DOMException && e.name === "AbortError") {
      traceNotice("warn", "Stopped by you. The server stops the run and stores it as aborted.");
      clearResult("You stopped this run before the reporter finished, so there is no conclusion. Everything recorded up to that point is in the trace and the ledger.");
    } else if (e instanceof ApiError) {
      traceNotice("bad", `${e.status === 429 ? "Rate limited" : "Rejected"}: ${e.message}`, e.issues.map((i) => `${i.path}: ${i.message}`));
      failedResult(e.status === 429 ? "Rate limited" : "The server rejected this run", e.status === 429 ? `${e.message} Wait a moment and run again.` : `${e.message} Fix the input and run again.`);
    } else {
      traceNotice("bad", "The stream closed before the run finished. Check your connection and try again.");
      failedResult("Connection lost", "The stream closed before the run finished. If the server kept going, the run appears under Recent runs.");
    }
  }
  finishStream();
}

function stop(): void {
  ui.controller?.abort();
}

/** Opens a stored run. Replays its events through the same reducer as a live run, then shows its current approvals. */
async function openRun(id: string, animate: boolean): Promise<void> {
  if (ui.controller) stop();
  if (selectedStage()) selectStage(null);
  reset();
  loadingResult("Loading the stored run…");
  let detail;
  try {
    detail = await api.run(id);
  } catch (e) {
    traceNotice("bad", e instanceof ApiError ? `Could not open run ${id}: ${e.message}` : `Could not open run ${id}.`);
    failedResult("Run not available", e instanceof ApiError && e.status === 404 ? "Runs are kept for 24 hours, in this server's memory unless a KV store is bound. This one is gone or belongs to another browser." : "The server could not be reached.");
    return;
  }
  const { run, integrity } = detail;
  history.replaceState(null, "", `?run=${run.id}`);
  const finish = () => {
    // The stored record carries decisions made after the run; the run.completed event does not.
    if (run.report) {
      ui.view.report = run.report as Report;
      paint();
      showResult({ runId: run.id, report: run.report as Report, audit: run.audit, integrity, verdicts: ui.view.verdicts, receipts: ui.view.receipts });
    } else if (run.status === "running") clearResult("This run is still in progress on the server. Open it again in a moment.");
    else if (run.error) failedResult(`This run ${run.status}`, run.error);
    else clearResult(`This run ${run.status} before the reporter finished, so there is no conclusion.`);
  };
  if (!animate) {
    for (const e of run.events) applyEvent(ui.view, e);
    paint();
    finish();
    return;
  }
  let i = 0;
  const step = () => {
    const e = run.events[i++];
    if (!e) return finish();
    applyEvent(ui.view, e);
    paint();
    ui.replayTimer = window.setTimeout(step, e.type === "agent.started" ? 260 : 45);
  };
  step();
}

function syncRunFromServer(run: PublicRun): void {
  if (run.report && ui.view.runId === run.report.runId) {
    ui.view.report = run.report as Report;
    renderGraph(ui.view);
    renderApprovals(ui.view);
  }
  void refreshRuns();
}

let syncingFromTrace = false;

async function init(): Promise<void> {
  $("#runs-open").prepend(icon("history", 14));
  $("#source-link").prepend(icon("source", 14));
  initRunsDrawer();
  initInspector();
  initTraceTools();
  watchGraphSize();
  onStageSelect((agent) => {
    if (!syncingFromTrace) setAgentFilter(agent);
    renderStageDetail(ui.view);
  });
  onTraceAgent((agent) => {
    syncingFromTrace = true;
    selectStage(agent && (AGENT_ORDER as string[]).includes(agent) ? (agent as AgentName) : null);
    syncingFromTrace = false;
  });
  onCite((id, quote) => {
    if (evidenceFilter()) setEvidenceFilter(null);
    focusReceipt(id, quote);
  });
  onEvidenceFilter((tool) => {
    const counts = filterLedger(tool);
    renderEvidence(ui.view, tool ? counts : undefined);
  });
  $("#approvals-pill").addEventListener("click", goToApprovals);
  onOpenRun((id, animate) => void openRun(id, animate));
  onRunUpdated(syncRunFromServer);
  onByokChange(renderMode);
  onCustomValidity((ok, reason) => {
    ui.customOk = ok;
    ui.customReason = reason;
    updateRunButton();
    renderContext(ui.view);
  });
  $("#tab-bundled").addEventListener("click", () => setTab("bundled"));
  $("#tab-custom").addEventListener("click", () => setTab("custom"));
  $("#tabs").addEventListener("keydown", (e) => {
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      setTab(ui.tab === "bundled" ? "custom" : "bundled");
      $(`#tab-${ui.tab}`).focus();
    }
  });
  $("#run").addEventListener("click", () => (ui.controller ? stop() : void start()));
  $("#view-trace").addEventListener("click", () => setPanel("trace"));
  $("#view-timeline").addEventListener("click", () => setPanel("timeline"));
  $("#view-tabs").addEventListener("keydown", (e) => {
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      setPanel(ui.panel === "trace" ? "timeline" : "trace");
      $(`#view-${ui.panel}`).focus();
    }
  });
  setPanel("trace");
  renderCustom();
  reset();
  idleResult();
  resetTrace(IDLE_TRACE);

  try {
    const [config, scenarios] = await Promise.all([api.config(), api.scenarios()]);
    ui.config = config;
    ui.scenarios = scenarios;
    ui.selected = scenarios[0]?.id ?? "";
    renderScenarios();
    renderFaults(config.faults);
    renderByok(config.byok.allowedHosts, config.byok.anyPublicHost);
    renderMode();
    void refreshRuns();
  } catch {
    $("#mode").replaceChildren(icon("warn", 14), "API unreachable");
    $("#mode").className = "mode err";
    $("#scenarios").replaceChildren(h("p", { class: "hint" }, "The server did not answer. Reload the page once it is running."));
  }
  setTab("bundled");

  const params = new URLSearchParams(location.search);
  const runId = params.get("run");
  if (runId) void openRun(runId, false);
  else if (params.get("sample") === "1") {
    setTab("custom");
    loadSample();
  }
}

void init();

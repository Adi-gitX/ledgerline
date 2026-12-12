import "./styles.css";
import type { AgentName, Fault, Report, RunEvent } from "../../src/core/types";
import { api, ApiError, type AppConfig, type PublicRun, type ScenarioInfo, streamRun } from "./api";
import { byokActive, onByokChange, renderByok } from "./byok";
import { customFields, customPayload, loadSample, onCustomValidity, renderCustom } from "./custom";
import { $, h, timeAgo } from "./dom";
import { evidenceFilter, onEvidenceFilter, renderEvidence, resetEvidence, setEvidenceFilter, usedSlots } from "./evidence";
import { onStageSelect, renderGraph, selectedStage, selectStage, STAGE_LABEL, STAGE_ROLE, STATE_WORD, watchGraphSize } from "./graph";
import { hydrateIcons, icon, type IconName } from "./icons";
import { initInspector, setInspectorTab } from "./inspector";
import { filterLedger, focusReceipt, ledgerCounts, renderLedger, resetLedger } from "./ledger";
import { AGENT_ORDER, applyEvent, createView, type RunView } from "./model";
import { initOverview, renderOverview, setOverviewRuns } from "./overview";
import { clearResult, failedResult, idleResult, loadingResult, onRunUpdated, showResult, updateResultContext } from "./result";
import { initRuns, onOpenRun, onRunsLoaded, recentRuns, refreshRuns, statusWord } from "./runs";
import { closeModal, currentView, initShell, onViewChange, openModal, setSearchSource, setView } from "./shell";
import { markLiveStart, renderStatus } from "./status";
import { renderTelemetry } from "./telemetry";
import { initTheme } from "./theme";
import { fmtMs, renderTimeline } from "./timeline";
import { toast } from "./toast";
import { eventsFor, initTraceTools, onCite, onTraceAgent, renderTrace, resetTrace, setAgentFilter, setTraceToolsVisible, traceNotice } from "./trace";

const FAULT_INFO: Record<Fault, { label: string; icon: IconName; desc: string }> = {
  hallucinated_citation: { label: "Hallucinated citation", icon: "fail", desc: "Hallucinated citation: the analyst adds a quote and a number that exist in no receipt, so expect a rejection and a revision round." },
  malformed_output: { label: "Malformed output", icon: "warn", desc: "Malformed output: the first analyst reply is truncated JSON, so expect a schema repair retry." },
  tool_timeout: { label: "Tool timeout", icon: "wait", desc: "Tool timeout: the first metric query hangs past its deadline, so expect a timeout, backoff and retry." },
  rate_limit: { label: "Provider 429", icon: "retry", desc: "Provider 429: the first model call is rate limited, so expect a Retry-After backoff." },
  unsafe_action: { label: "Unsafe action", icon: "blocked", desc: "Unsafe action: the remediator suggests DROP TABLE, so expect the guardian to block it and a 409 if anyone tries to approve it." },
};

const IDLE_TRACE = "Start an investigation and every event the agents emit streams here in order: plans, tool calls, receipts, verdicts and policy decisions.";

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
  renderUsage(v);
  updateResultContext(v.verdicts, v.receipts);
  $("#evidence-count").textContent = v.receiptOrder.length ? String(v.receiptOrder.length) : "";
  if (ui.panel === "timeline") renderTimeline(v);
  renderOverview(v, currentView() === "overview");
}

/** How many proposed actions wait on a person: the bell, the sidebar badge and the inspector tab. */
function renderApprovals(v: RunView): void {
  const actions = v.report?.actions ?? [];
  const pending = actions.filter((a) => a.approval.state === "pending_approval").length;
  const bell = $("#approvals-pill");
  const label = pending ? `${pending} action${pending === 1 ? "" : "s"} awaiting approval` : "No actions awaiting approval";
  bell.setAttribute("aria-label", label);
  bell.title = label;
  $(".bell-dot").hidden = !pending;
  const nav = $("#nav-approvals-count");
  nav.textContent = pending ? String(pending) : "";
  nav.hidden = !pending;
  const count = $("#actions-count");
  count.textContent = pending ? String(pending) : actions.length ? String(actions.length) : "";
  count.className = `badge${pending ? " warn" : ""}`;
}

function goToApprovals(): void {
  setView("investigate", { tab: "actions" });
  requestAnimationFrame(() => {
    const operator = document.getElementById("operator") as HTMLInputElement | null;
    (operator && !operator.value ? operator : document.querySelector<HTMLButtonElement>("#approvals .btn.approve"))?.focus();
  });
}

/** The sidebar card: the open run's tool calls against the per-run budget the server announced. */
function renderUsage(v: RunView): void {
  const budget = v.evidence.budget;
  const used = usedSlots(v.evidence);
  $("#usage-n").textContent = budget !== null ? `${used}/${budget}` : v.runId ? String(used) : "";
  $("#usage-fill").style.transform = `scaleX(${budget ? Math.min(1, used / budget) : 0})`;
  $("#usage-note").textContent = v.runId
    ? `Tool calls in the open run${v.evidence.cached ? `, plus ${v.evidence.cached} free cache hit${v.evidence.cached === 1 ? "" : "s"}` : ""}.`
    : "Tool calls per run appear here once a run is open. Cache hits are free.";
  $("#nav-live").hidden = !ui.controller;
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
  const clear = h("button", { class: "btn btn-line small", type: "button" }, icon("close", 12), "Clear");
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
    mode.replaceChildren(h("span", { class: "dot ok", "aria-hidden": "true" }), "Live", h("span", { class: "model", translate: "no" }, model));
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
  $("#usage-cta").textContent = byok ? "Manage your model key" : cfg?.mode === "llm" ? "Model settings" : "Use your own model key";
  $("#foot").textContent =
    byok || cfg?.mode === "llm"
      ? "Live mode: the planner, investigator, analyst and remediator call a model. Verification, policy and reporting stay deterministic code."
      : "Simulation mode: the reasoning steps come from deterministic heuristics, not a model. Tool calls, receipts, verification, retries and policy checks are the real code paths. Add your own key below to use a model.";
}

function renderScenarios(): void {
  const busy = !!ui.controller;
  $("#scenarios").replaceChildren(
    ...ui.scenarios.map((s) => {
      const on = s.id === ui.selected;
      const b = h("button", { class: "chip", type: "button", "aria-pressed": String(on), disabled: busy, "data-id": s.id }, icon(on ? "check" : "pipeline", 13), h("span", {}, s.title));
      b.addEventListener("click", () => {
        if (ui.controller) return;
        ui.selected = s.id;
        renderScenarios();
        renderContext(ui.view);
        updateRunButton();
        $(`#scenarios [data-id="${s.id}"]`)?.focus();
      });
      return b;
    }),
  );
  const sc = ui.scenarios.find((s) => s.id === ui.selected);
  $("#incident").replaceChildren(...(sc ? [h("code", { translate: "no" }, sc.id), h("span", {}, sc.report)] : []));
}

function renderFaultDesc(): void {
  const picked = [...ui.faults];
  $("#fault-desc").textContent = picked.length
    ? picked.map((f) => FAULT_INFO[f]?.desc ?? f).join(" ")
    : "None selected, so the run takes the happy path. Pick a failure to watch the retries, rejections and policy gate handle it.";
}

function renderFaults(faults: Fault[]): void {
  $("#faults").replaceChildren(
    ...faults.map((f) => {
      const info = FAULT_INFO[f];
      const input = h("input", { type: "checkbox", class: "sr-only", value: f }) as HTMLInputElement;
      const tile = h(
        "label",
        { class: "tile" },
        input,
        h("span", { class: "tile-ic" }, icon(info?.icon ?? "warn", 16)),
        h("span", { class: "tile-l" }, info?.label ?? f),
        h("span", { class: "tile-check", "aria-hidden": "true" }, icon("check", 11)),
      );
      input.addEventListener("change", () => {
        if (input.checked) ui.faults.add(f);
        else ui.faults.delete(f);
        tile.classList.toggle("on", input.checked);
        renderFaultDesc();
      });
      return tile;
    }),
  );
  renderFaultDesc();
}

function setBusy(): void {
  const busy = !!ui.controller;
  for (const input of document.querySelectorAll<HTMLInputElement>("#faults input")) input.disabled = busy;
  for (const b of document.querySelectorAll<HTMLButtonElement>("#scenarios .chip")) b.disabled = busy;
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
  const run = $<HTMLButtonElement>("#run");
  const modalRun = $<HTMLButtonElement>("#modal-run");
  setBusy();
  if (ui.controller) {
    run.replaceChildren(icon("stop", 14), "Stop run");
    run.classList.add("stop");
    run.disabled = false;
    modalRun.disabled = true;
    $("#run-why").textContent = "";
    $("#modal-why").textContent = "A run is in progress. Stop it first.";
    return;
  }
  run.classList.remove("stop");
  run.replaceChildren(icon("play", 14), ui.view.runId ? "Run again" : "Run investigation");
  const blocked = ui.tab === "custom" ? !ui.customOk : !ui.selected;
  const reason = ui.tab === "custom" ? (ui.customOk ? "" : ui.customReason) : ui.selected ? "" : "Pick an incident first.";
  run.disabled = blocked;
  modalRun.disabled = blocked;
  modalRun.replaceChildren(icon("play", 14), ui.tab === "custom" ? "Investigate this incident" : "Start investigation");
  $("#run-why").textContent = reason;
  $("#modal-why").textContent = reason;
}

function finishStream(): void {
  ui.controller = null;
  updateRunButton();
  renderStatus(ui.view, false);
  renderApprovals(ui.view);
  renderUsage(ui.view);
  const v = ui.view;
  if (v.report && v.runId) {
    showResult({ runId: v.runId, report: v.report, audit: [], integrity: { ledgerRoot: v.report.ledgerRoot, auditHead: v.report.auditHead, valid: true }, verdicts: v.verdicts, receipts: v.receipts });
    const pending = v.report.actions.filter((a) => a.approval.state === "pending_approval").length;
    const showConclusion = () => setView("investigate", { tab: "conclusion" });
    if (v.report.rootCause)
      toast({
        tone: "ok",
        message: pending ? `Root cause verified. ${pending} action${pending === 1 ? " awaits" : "s await"} your approval.` : "Root cause verified. Every claim in it quotes a receipt.",
        action: pending ? { label: "Review actions", run: goToApprovals } : { label: "View conclusion", run: showConclusion },
      });
    else toast({ tone: "warn", message: "Inconclusive: no claim survived verification, so nothing was guessed.", action: { label: "View conclusion", run: showConclusion } });
  } else if (v.error) failedResult("The run failed", v.error);
  if (v.runId) history.replaceState(null, "", `?run=${v.runId}${location.hash}`);
  void refreshRuns();
}

async function start(): Promise<void> {
  if (ui.controller) return;
  const pace = $<HTMLInputElement>("#pace").checked ? undefined : 0;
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
  renderUsage(ui.view);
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
      failedResult("Connection lost", "The stream closed before the run finished. If the server kept going, the run appears under Run history.");
    }
  }
  finishStream();
}

function stop(): void {
  ui.controller?.abort();
}

/** Starts from the dialog: closes it and moves to the investigation, where the run streams. */
function startFromModal(): void {
  if ($<HTMLButtonElement>("#modal-run").disabled) return;
  closeModal(false);
  setView("investigate");
  void start();
  requestAnimationFrame(() => $("#run").focus());
}

/** Opens a stored run. Replays its events through the same reducer as a live run, then shows its current approvals. */
async function openRun(id: string, animate: boolean): Promise<void> {
  if (ui.controller) stop();
  if (selectedStage()) selectStage(null);
  reset();
  loadingResult("Loading the stored run.");
  let detail;
  try {
    detail = await api.run(id);
  } catch (e) {
    traceNotice("bad", e instanceof ApiError ? `Could not open run ${id}: ${e.message}` : `Could not open run ${id}.`);
    failedResult("Run not available", e instanceof ApiError && e.status === 404 ? "Runs are kept for 24 hours, in this server's memory unless a KV store is bound. This one is gone or belongs to another browser." : "The server could not be reached.");
    return;
  }
  const { run, integrity } = detail;
  history.replaceState(null, "", `?run=${run.id}${location.hash}`);
  const finish = () => {
    // The stored record carries decisions made after the run; the run.completed event does not.
    if (run.report) {
      ui.view.report = run.report as Report;
      paint();
      showResult({ runId: run.id, report: run.report as Report, audit: run.audit, integrity, verdicts: ui.view.verdicts, receipts: ui.view.receipts });
    } else if (run.status === "running") clearResult("This run is still in progress on the server. Open it again in a moment.");
    else if (run.error) failedResult(`This run ${run.status}`, run.error);
    else clearResult(`This run ${run.status} before the reporter finished, so there is no conclusion.`);
    updateRunButton();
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

function openNew(): void {
  if (ui.controller) {
    setView("investigate");
    toast({ tone: "info", message: "A run is in progress. Stop it before starting another." });
    return;
  }
  openModal();
}

function showRun(id: string, animate = false): void {
  setView("investigate");
  void openRun(id, animate);
}

let syncingFromTrace = false;

async function init(): Promise<void> {
  initTheme();
  hydrateIcons();
  initInspector();
  initShell();
  initRuns();
  initTraceTools();
  watchGraphSize();
  initOverview({
    openRun: (id) => showRun(id),
    openAgent: (agent, panel) => {
      setView("investigate");
      setPanel(panel);
      selectStage(agent);
    },
    openTool: (tool) => {
      setView("investigate", { tab: "evidence" });
      setEvidenceFilter(tool);
    },
    newRun: openNew,
  });
  onViewChange((view) => {
    renderOverview(ui.view, view === "overview");
    if (view === "investigate") renderGraph(ui.view);
  });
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
  $("#hub-open").addEventListener("click", () => setView("investigate", { tab: "evidence" }));
  for (const id of ["#top-new", "#ov-new", "#inv-change"]) $(id).addEventListener("click", openNew);
  $("#modal-run").addEventListener("click", startFromModal);
  onOpenRun((id, animate) => showRun(id, animate));
  onRunsLoaded(setOverviewRuns);
  onRunUpdated(syncRunFromServer);
  onByokChange(renderMode);
  onCustomValidity((ok, reason) => {
    ui.customOk = ok;
    ui.customReason = reason;
    updateRunButton();
    renderContext(ui.view);
  });
  setSearchSource(() => [
    ...ui.scenarios.map((s) => ({
      kind: "incident" as const,
      id: s.id,
      title: s.title,
      meta: "Bundled incident",
      run: () => {
        if (ui.controller) return openNew();
        ui.selected = s.id;
        setTab("bundled");
        renderScenarios();
        updateRunButton();
        openModal();
      },
    })),
    ...recentRuns().map((r) => ({
      kind: "run" as const,
      id: r.id,
      title: r.title,
      meta: `${statusWord(r.status)}, ${timeAgo(r.createdAt)}`,
      run: () => showRun(r.id),
    })),
  ]);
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
  if (runId) {
    if (!location.hash) setView("investigate", { push: false });
    void openRun(runId, false);
  } else if (params.get("sample") === "1") {
    setTab("custom");
    loadSample();
    openModal();
  }
}

void init();

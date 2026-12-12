import "./styles.css";
import type { Fault, Report, RunEvent } from "../../src/core/types";
import { api, ApiError, type AppConfig, type PublicRun, type ScenarioInfo, streamRun } from "./api";
import { byokActive, onByokChange, renderByok } from "./byok";
import { customPayload, loadSample, onCustomValidity, renderCustom } from "./custom";
import { $, h } from "./dom";
import { renderGraph } from "./graph";
import { evidenceFilter, onEvidenceFilter, renderEvidence, resetEvidence, setEvidenceFilter } from "./evidence";
import { filterLedger, focusReceipt, ledgerCounts, renderLedger, resetLedger } from "./ledger";
import { applyEvent, createView, type RunView } from "./model";
import { clearResult, loadingResult, onRunUpdated, showResult } from "./result";
import { initRunsDrawer, onOpenRun, refreshRuns } from "./runs";
import { markLiveStart, renderStatus } from "./status";
import { renderTimeline } from "./timeline";
import { onCite, renderTrace, resetTrace, traceNotice } from "./trace";

const FAULT_INFO: Record<Fault, { label: string; desc: string }> = {
  hallucinated_citation: { label: "Hallucinated citation", desc: "Analyst adds a quote and a number that exist in no receipt. Expect rejection and a revision round." },
  malformed_output: { label: "Malformed model output", desc: "First analyst reply is truncated JSON. Expect a schema repair retry." },
  tool_timeout: { label: "Tool timeout", desc: "First metric query hangs past its deadline. Expect timeout, backoff, retry." },
  rate_limit: { label: "Provider 429", desc: "First model call is rate limited. Expect Retry-After backoff." },
  unsafe_action: { label: "Unsafe action", desc: "Remediator suggests DROP TABLE. Expect the guardian to block it, and a 409 if anyone tries to approve it." },
};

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
  renderGraph(ui.view);
  renderCounters(ui.view);
  renderTrace(ui.view);
  renderLedger(ui.view);
  renderEvidence(ui.view, evidenceFilter() ? ledgerCounts() : undefined);
  renderStatus(ui.view, !!ui.controller);
  renderApprovals(ui.view);
  if (ui.panel === "timeline") renderTimeline(ui.view);
}

/** Header request pill: how many proposed actions wait on a human, and a way to get to them. */
function renderApprovals(v: RunView): void {
  const pill = $("#approvals-pill");
  const pending = v.report?.actions.filter((a) => a.approval.state === "pending_approval").length ?? 0;
  pill.hidden = !pending;
  pill.textContent = pending ? `${pending} awaiting approval` : "";
}

function goToApprovals(): void {
  const table = document.getElementById("approvals");
  if (!table) return;
  table.scrollIntoView({ behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "center" });
  const operator = document.getElementById("operator") as HTMLInputElement | null;
  (operator && !operator.value ? operator : table.querySelector<HTMLButtonElement>("button.mini.ok"))?.focus({ preventScroll: true });
}

function reset(message: string): void {
  window.clearTimeout(ui.replayTimer);
  ui.view = createView();
  resetTrace();
  resetLedger();
  resetEvidence();
  clearResult(message);
  paint();
}

const COUNTERS: { label: string; value: (v: RunView) => number; tone: "warn" | "bad" | "" }[] = [
  { label: "tool calls", value: (v) => v.counters.tools, tone: "" },
  { label: "cache hits", value: (v) => v.counters.cached, tone: "" },
  { label: "retries", value: (v) => v.counters.retries, tone: "warn" },
  { label: "schema repairs", value: (v) => v.counters.repairs, tone: "warn" },
  { label: "quarantined lines", value: (v) => v.counters.quarantined + v.inputQuarantined, tone: "bad" },
  { label: "claims rejected", value: (v) => v.counters.rejected, tone: "warn" },
  { label: "actions blocked", value: (v) => v.counters.blocked, tone: "bad" },
];
let counterTiles: { tile: HTMLElement; num: HTMLElement }[] = [];

/** Tiles are built once and updated in place, so a changed value can pop instead of the whole row redrawing. */
function renderCounters(v: RunView): void {
  if (!counterTiles.length) {
    counterTiles = COUNTERS.map((c) => {
      const num = h("b", {}, "0");
      return { tile: h("div", { class: "counter" }, num, h("span", {}, c.label)), num };
    });
    $("#counters").replaceChildren(...counterTiles.map((t) => t.tile));
  }
  COUNTERS.forEach((c, i) => {
    const { tile, num } = counterTiles[i]!;
    const value = c.value(v);
    if (num.textContent !== String(value)) {
      num.textContent = String(value);
      if (value) {
        num.classList.remove("pop");
        void num.offsetWidth;
        num.classList.add("pop");
      }
    }
    tile.className = `counter${value && c.tone ? ` ${c.tone}` : ""}`;
  });
}

function setPanel(panel: "trace" | "timeline"): void {
  ui.panel = panel;
  $("#view-tabs").dataset.active = panel;
  for (const p of ["trace", "timeline"] as const) {
    const btn = $(`#view-${p}`);
    btn.setAttribute("aria-selected", String(p === panel));
    btn.tabIndex = p === panel ? 0 : -1;
    $(`#${p}`).hidden = p !== panel;
  }
  if (panel === "timeline") renderTimeline(ui.view);
}

function renderMode(): void {
  const mode = $("#mode");
  const byok = byokActive();
  const cfg = ui.config;
  if (byok) {
    mode.textContent = `Live LLM (your key): ${byok.model}`;
    mode.className = "mode live";
  } else if (cfg?.mode === "llm") {
    mode.textContent = `Live LLM: ${cfg.model}`;
    mode.className = "mode live";
  } else if (cfg) {
    mode.textContent = "Simulation mode: deterministic heuristics, no LLM calls";
    mode.className = "mode sim";
  }
  $("#foot").textContent =
    byok || cfg?.mode === "llm"
      ? "Live mode: planner, investigator, analyst and remediator call an LLM. Verification, policy and reporting stay deterministic code."
      : "Simulation mode: the reasoning steps come from deterministic heuristics, not a model. Tool calls, receipts, verification, retries and policy checks are the real code paths. Add your own key under Live LLM to use a model.";
}

function renderScenarios(): void {
  $("#scenarios").replaceChildren(
    ...ui.scenarios.map((s) => {
      const b = h("button", { class: "scenario" + (s.id === ui.selected ? " on" : ""), type: "button", "aria-pressed": String(s.id === ui.selected) }, h("strong", {}, s.title), h("span", {}, s.id));
      b.addEventListener("click", () => {
        if (ui.controller) return;
        ui.selected = s.id;
        renderScenarios();
      });
      return b;
    }),
  );
  $("#incident").textContent = ui.scenarios.find((s) => s.id === ui.selected)?.report ?? "";
}

function renderFaults(faults: Fault[]): void {
  $("#faults").replaceChildren(
    ...faults.map((f) => {
      const input = h("input", { type: "checkbox", value: f }) as HTMLInputElement;
      input.addEventListener("change", () => (input.checked ? ui.faults.add(f) : ui.faults.delete(f)));
      return h("label", { class: "fault" }, input, h("div", {}, h("strong", {}, FAULT_INFO[f]?.label ?? f), h("small", {}, FAULT_INFO[f]?.desc ?? "")));
    }),
  );
}

function setTab(tab: "bundled" | "custom"): void {
  ui.tab = tab;
  $("#tabs").dataset.active = tab;
  for (const t of ["bundled", "custom"] as const) {
    const btn = $(`#tab-${t}`);
    btn.setAttribute("aria-selected", String(t === tab));
    btn.tabIndex = t === tab ? 0 : -1;
    $(`#pane-${t}`).hidden = t !== tab;
  }
  updateRunButton();
}

function updateRunButton(): void {
  const run = $("#run") as HTMLButtonElement;
  const why = $("#run-why");
  if (ui.controller) {
    run.textContent = "Stop run";
    run.classList.add("stop");
    run.disabled = false;
    why.textContent = "";
    return;
  }
  run.classList.remove("stop");
  run.textContent = ui.tab === "custom" ? "Triage this incident" : "Run triage";
  const blocked = ui.tab === "custom" && !ui.customOk;
  run.disabled = blocked;
  why.textContent = blocked ? ui.customReason : "";
}

function finishStream(): void {
  ui.controller = null;
  updateRunButton();
  renderStatus(ui.view, false);
  renderApprovals(ui.view);
  const v = ui.view;
  if (v.report && v.runId) showResult({ runId: v.runId, report: v.report, audit: [], integrity: { ledgerRoot: v.report.ledgerRoot, auditHead: v.report.auditHead, valid: true } });
  else if (v.error) $("#result").replaceChildren(h("p", { class: "error" }, v.error));
  if (v.runId) history.replaceState(null, "", `?run=${v.runId}`);
  void refreshRuns();
}

async function start(): Promise<void> {
  if (ui.controller) return;
  const pace = ($("#pace") as HTMLInputElement).checked ? undefined : 0;
  const faults = [...ui.faults];
  const custom = ui.tab === "custom";
  if (!custom && !ui.selected) return;
  reset("Running...");
  loadingResult("Agents are working. The report appears once the reporter finishes, with verified claims only.");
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
    if (e instanceof DOMException && e.name === "AbortError") traceNotice("warn", "Stopped by you. The server stops the run and stores it as aborted.");
    else if (e instanceof ApiError) {
      traceNotice("bad", `${e.status === 429 ? "Rate limited" : "Rejected"}: ${e.message}`, e.issues.map((i) => `${i.path}: ${i.message}`));
      clearResult("Fix the input and run again.");
    } else traceNotice("bad", "The stream closed before the run finished. Check your connection and try again.");
  }
  finishStream();
}

function stop(): void {
  ui.controller?.abort();
}

/** Opens a stored run. Replays its events through the same reducer as a live run, then shows its current approvals. */
async function openRun(id: string, animate: boolean): Promise<void> {
  if (ui.controller) stop();
  reset("Loading run...");
  loadingResult("Loading the stored run...");
  let detail;
  try {
    detail = await api.run(id);
  } catch (e) {
    traceNotice("bad", e instanceof ApiError ? `Could not open run ${id}: ${e.message}` : `Could not open run ${id}.`);
    clearResult("Run not available.");
    return;
  }
  const { run, integrity } = detail;
  history.replaceState(null, "", `?run=${run.id}`);
  const finish = () => {
    // The stored record carries decisions made after the run; the run.completed event does not.
    if (run.report) {
      ui.view.report = run.report as Report;
      renderGraph(ui.view);
      renderApprovals(ui.view);
    }
    if (run.report) showResult({ runId: run.id, report: run.report as Report, audit: run.audit, integrity });
    else clearResult(run.status === "running" ? "This run is still in progress on the server. Open it again in a moment." : `This run ${run.status}${run.error ? `: ${run.error}` : ""}.`);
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

async function init(): Promise<void> {
  initRunsDrawer();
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
  reset("The report appears here once the reporter finishes. It only contains claims that passed verification.");
  resetTrace("Pick an incident, or paste your own, and press Run. Events stream here as each agent works.");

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
    $("#mode").textContent = "API unreachable";
    $("#mode").className = "mode err";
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

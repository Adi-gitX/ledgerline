import { $, h } from "./dom";
import type { RunView } from "./model";
import { fmtMs } from "./timeline";

/**
 * The line above the trace: what the active agent says it is doing and how long the run has
 * been going. A live run ticks a local clock between events; once the run ends the figure snaps
 * to the server's own duration. A replay shows the event clock, never the replay's wall time.
 */

let frame = 0;
let liveSince = 0;

function stopClock(): void {
  cancelAnimationFrame(frame);
  frame = 0;
}

function startClock(el: HTMLElement): void {
  if (frame) return;
  const tick = () => {
    el.textContent = `${((performance.now() - liveSince) / 1000).toFixed(1)} s`;
    frame = requestAnimationFrame(tick);
  };
  frame = requestAnimationFrame(tick);
}

/** Call when a live stream starts, so the clock counts from the request, not from the first paint. */
export function markLiveStart(): void {
  stopClock();
  liveSince = performance.now();
}

const pixels = () => h("span", { class: "px", "aria-hidden": "true" }, ...Array.from({ length: 9 }, () => h("i")));

export function renderStatus(v: RunView, live: boolean): void {
  const box = $("#run-status");
  const runId = v.runId ? h("code", { class: "st-id", title: v.runId }, v.runId) : null;
  const mode = v.runId ? h("span", { class: "st-mode" }, v.mode === "llm" ? v.model : "simulation") : null;

  if (v.phase === "idle") {
    stopClock();
    box.replaceChildren();
    return;
  }
  if (v.phase === "running") {
    // Built once per run and updated in place, so the loader never restarts mid-cycle.
    let label = box.querySelector<HTMLElement>(".st-label");
    let time = box.querySelector<HTMLElement>(".st-time");
    if (!label || !time || !box.querySelector(".px")) {
      label = h("span", { class: "st-label shimmer" });
      time = h("span", { class: "st-time" });
      box.replaceChildren(pixels(), label, time);
    }
    const who = v.active ? `${v.active[0]?.toUpperCase()}${v.active.slice(1)}` : "Starting";
    label.textContent = v.activeNote ? `${who}: ${v.activeNote}` : `${who}...`;
    if (live) startClock(time);
    else {
      stopClock();
      time.textContent = fmtMs(v.timeline.elapsed);
    }
    return;
  }
  stopClock();
  const total = v.report?.stats.durationMs ?? v.timeline.elapsed;
  const text = v.phase === "completed" ? `Completed in ${fmtMs(total)}` : `Failed after ${fmtMs(v.timeline.elapsed)}`;
  box.replaceChildren(h("span", { class: `st-done ${v.phase}` }, text), runId ?? "", mode ?? "");
}

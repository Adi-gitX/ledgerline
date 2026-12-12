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

export function renderStatus(v: RunView, live: boolean): void {
  const box = $("#run-status");
  if (v.phase === "idle") {
    stopClock();
    box.replaceChildren();
    return;
  }
  if (v.phase === "running") {
    // Built once per run and updated in place, so the clock never restarts mid-run.
    let label = box.querySelector<HTMLElement>(".st-label");
    let time = box.querySelector<HTMLElement>(".st-time");
    if (!label || !time) {
      label = h("span", { class: "st-label" });
      time = h("span", { class: "st-time", "aria-hidden": "true" });
      box.replaceChildren(h("span", { class: "st-live", "aria-hidden": "true" }), label, time);
    }
    const who = v.active ? `${v.active[0]?.toUpperCase()}${v.active.slice(1)}` : "Starting";
    label.textContent = v.activeNote ? `${who}: ${v.activeNote}` : `${who}…`;
    if (live) startClock(time);
    else {
      stopClock();
      time.textContent = fmtMs(v.timeline.elapsed);
    }
    return;
  }
  stopClock();
  const total = v.report?.stats.durationMs ?? v.timeline.elapsed;
  const stopped = v.phase === "failed" && /aborted/i.test(v.error ?? "");
  const text = v.phase === "completed" ? `Completed in ${fmtMs(total)}` : stopped ? `Stopped after ${fmtMs(v.timeline.elapsed)}` : `Failed after ${fmtMs(v.timeline.elapsed)}`;
  box.replaceChildren(h("span", { class: `st-done ${stopped ? "stopped" : v.phase}` }, text));
}

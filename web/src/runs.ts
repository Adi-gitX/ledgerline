import type { RunSummary } from "../../src/core/store";
import { api, ApiError } from "./api";
import { $, button, h, timeAgo } from "./dom";
import { icon } from "./icons";

/** Recent runs drawer: lists this browser's runs and opens one for replay. */

let onOpen: (id: string, animate: boolean) => void = () => {};
let lastFocus: HTMLElement | null = null;

export function onOpenRun(fn: (id: string, animate: boolean) => void): void {
  onOpen = fn;
}

const STATUS_CLASS: Record<string, string> = { resolved: "ok", awaiting_approval: "wait", inconclusive: "warn", running: "info", failed: "bad", aborted: "bad" };

function row(r: RunSummary): HTMLElement {
  const replay = button("", "btn-line small", () => open(r.id, true), { "aria-label": `Replay ${r.title}` });
  replay.replaceChildren(icon("play", 12), "Replay");
  const openBtn = button("Open", "btn-line small", () => open(r.id, false), { "aria-label": `Open ${r.title}` });
  return h(
    "tr",
    {},
    h("td", {}, h("span", { class: "title" }, r.title), r.rootCause ? h("span", { class: "rc" }, r.rootCause) : null, h("code", { translate: "no" }, r.id)),
    h(
      "td",
      {},
      h("span", { class: `run-state ${STATUS_CLASS[r.status] ?? ""}` }, r.status.replaceAll("_", " ")),
      r.pendingApprovals ? h("span", { class: "rc" }, `${r.pendingApprovals} awaiting approval`) : null,
    ),
    h("td", {}, r.sourceKind === "custom" ? "pasted" : r.scenarioId, h("span", { class: "rc" }, r.mode === "llm" ? `${r.byok ? "your key, " : ""}${r.model}` : "simulation")),
    h("td", { class: "when", title: r.createdAt }, timeAgo(r.createdAt)),
    h("td", {}, h("div", { class: "ops" }, replay, openBtn)),
  );
}

function open(id: string, animate: boolean): void {
  closeDrawer();
  onOpen(id, animate);
}

export async function refreshRuns(): Promise<void> {
  const list = $("#runs-list");
  try {
    const { runs, store } = await api.runs();
    $("#runs-store").textContent =
      store === "kv" ? "Stored in Workers KV for 24 hours." : "Kept in this server's memory for up to 24 hours (newest 200). Without a KV binding, a Workers deployment may not see runs made on another instance.";
    list.replaceChildren(
      runs.length
        ? h(
            "table",
            { class: "runs-table" },
            h("thead", {}, h("tr", {}, h("th", { scope: "col" }, "Incident"), h("th", { scope: "col" }, "Outcome"), h("th", { scope: "col" }, "Source"), h("th", { scope: "col" }, "Started"), h("th", { scope: "col" }, h("span", { class: "sr-only" }, "Actions")))),
            h("tbody", {}, ...runs.map(row)),
          )
        : h("p", { class: "runs-empty" }, "No runs from this browser yet. Start one and it appears here."),
    );
    $("#runs-count").textContent = runs.length ? String(runs.length) : "";
  } catch (e) {
    list.replaceChildren(h("p", { class: "runs-error", role: "alert" }, e instanceof ApiError ? e.message : "Could not load runs."));
  }
}

const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
let hideTimer = 0;

/** Unhide first, then add .show on the next frame so the slide and fade actually transition. */
export function openDrawer(): void {
  window.clearTimeout(hideTimer);
  lastFocus = document.activeElement as HTMLElement | null;
  const d = $("#runs-drawer");
  const scrim = $("#scrim");
  d.hidden = false;
  scrim.hidden = false;
  requestAnimationFrame(() => {
    d.classList.add("show");
    scrim.classList.add("show");
  });
  void refreshRuns();
  ($("#runs-close") as HTMLButtonElement).focus();
}

export function closeDrawer(): void {
  const d = $("#runs-drawer");
  const scrim = $("#scrim");
  d.classList.remove("show");
  scrim.classList.remove("show");
  const hide = () => {
    d.hidden = true;
    scrim.hidden = true;
  };
  if (reducedMotion()) hide();
  else hideTimer = window.setTimeout(hide, 220);
  lastFocus?.focus();
}

export function initRunsDrawer(): void {
  $("#runs-open").addEventListener("click", openDrawer);
  $("#runs-close").addEventListener("click", closeDrawer);
  $("#runs-refresh").addEventListener("click", () => void refreshRuns());
  $("#scrim").addEventListener("click", closeDrawer);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && $("#runs-drawer").classList.contains("show")) closeDrawer();
  });
}

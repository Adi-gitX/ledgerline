import type { RunSummary } from "../../src/core/store";
import { api, ApiError } from "./api";
import { $, button, h, timeAgo } from "./dom";
import { icon } from "./icons";

/**
 * This browser's runs: the Run history table, the sidebar's recent list, and the list the
 * overview and search read from. Every row comes from GET /api/runs; nothing is kept locally.
 */

let onOpen: (id: string, animate: boolean) => void = () => {};
let onLoaded: (runs: RunSummary[], error: string | null) => void = () => {};
let runs: RunSummary[] = [];
let loaded = false;

export function onOpenRun(fn: (id: string, animate: boolean) => void): void {
  onOpen = fn;
}
export function onRunsLoaded(fn: (runs: RunSummary[], error: string | null) => void): void {
  onLoaded = fn;
}
export const recentRuns = (): RunSummary[] => runs;
export const runsLoaded = (): boolean => loaded;

export const STATUS_CLASS: Record<string, string> = { resolved: "ok", awaiting_approval: "wait", inconclusive: "warn", running: "info", failed: "bad", aborted: "bad" };
export const statusWord = (s: string): string => s.replaceAll("_", " ");
const statusLabel = (s: string): string => {
  const w = statusWord(s);
  return w.charAt(0).toUpperCase() + w.slice(1);
};

function row(r: RunSummary): HTMLElement {
  const replay = button("", "btn btn-line small", () => onOpen(r.id, true), { "aria-label": `Replay ${r.title}` });
  replay.replaceChildren(icon("play", 12), "Replay");
  const openBtn = button("Open", "btn btn-line small", () => onOpen(r.id, false), { "aria-label": `Open ${r.title}` });
  return h(
    "tr",
    {},
    h("td", {}, h("span", { class: "title" }, r.title), r.rootCause ? h("span", { class: "rc" }, r.rootCause) : null, h("code", { translate: "no" }, r.id)),
    h(
      "td",
      {},
      h("span", { class: `status-pill ${STATUS_CLASS[r.status] ?? ""}` }, statusLabel(r.status)),
      r.pendingApprovals && r.status !== "awaiting_approval" ? h("span", { class: "rc" }, `${r.pendingApprovals} awaiting approval`) : null,
    ),
    h("td", { class: "nowrap" }, r.sourceKind === "custom" ? "pasted" : r.scenarioId, h("span", { class: "rc" }, r.mode === "llm" ? `${r.byok ? "your key, " : ""}${r.model}` : "simulation")),
    h("td", { class: "when", title: r.createdAt }, timeAgo(r.createdAt)),
    h("td", {}, h("div", { class: "ops" }, replay, openBtn)),
  );
}

function sideItem(r: RunSummary): HTMLElement {
  const b = h(
    "button",
    { class: "side-run", type: "button", title: `${r.title}, ${statusWord(r.status)}` },
    h("i", { class: `dot ${STATUS_CLASS[r.status] ?? ""}`, "aria-hidden": "true" }),
    h("span", { class: "sr-title" }, r.title),
    h("span", { class: "sr-when" }, timeAgo(r.createdAt)),
  );
  b.addEventListener("click", () => onOpen(r.id, false));
  return b;
}

export async function refreshRuns(): Promise<void> {
  const list = $("#runs-list");
  let error: string | null = null;
  try {
    const res = await api.runs();
    runs = res.runs;
    loaded = true;
    $("#runs-store").textContent =
      res.store === "kv" ? "Stored in Workers KV for 24 hours." : "Kept in this server's memory for up to 24 hours, newest 200. A server restart clears them.";
    list.replaceChildren(
      runs.length
        ? h(
            "table",
            { class: "runs-table" },
            h("thead", {}, h("tr", {}, h("th", { scope: "col" }, "Incident"), h("th", { scope: "col" }, "Outcome"), h("th", { scope: "col" }, "Source"), h("th", { scope: "col" }, "Started"), h("th", { scope: "col" }, h("span", { class: "sr-only" }, "Actions")))),
            h("tbody", {}, ...runs.map(row)),
          )
        : h("p", { class: "runs-empty" }, "No runs from this browser yet. Start an investigation and it appears here."),
    );
    $("#runs-count").textContent = runs.length ? String(runs.length) : "";
    $("#side-runs").replaceChildren(...(runs.length ? runs.slice(0, 5).map(sideItem) : [h("p", { class: "side-empty" }, "None yet")]));
  } catch (e) {
    error = e instanceof ApiError ? e.message : "The server could not be reached.";
    list.replaceChildren(h("p", { class: "runs-error", role: "alert" }, `Could not load runs: ${error}`));
  }
  onLoaded(runs, error);
}

export function initRuns(): void {
  $("#runs-refresh").addEventListener("click", () => void refreshRuns());
}

import { $ } from "./dom";

/** The inspector's three tabs: Conclusion, Actions, Evidence. Arrow keys move between them. */

export type InspTab = "conclusion" | "actions" | "evidence";
const TABS: InspTab[] = ["conclusion", "actions", "evidence"];
let current: InspTab = "conclusion";
let onPick: (t: InspTab) => void = () => {};

/** Called when the reader picks a tab themselves, so the shell can keep the URL and sidebar in step. */
export function onInspectorPick(fn: (t: InspTab) => void): void {
  onPick = fn;
}

export const inspectorTab = (): InspTab => current;

const reduced = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Shows a tab. With reveal, brings the inspector into view when it sits below the workspace. */
export function setInspectorTab(tab: InspTab, opts: { focus?: boolean; reveal?: boolean } = {}): void {
  current = tab;
  for (const t of TABS) {
    const btn = $(`#tab-${t}`);
    btn.setAttribute("aria-selected", String(t === tab));
    btn.tabIndex = t === tab ? 0 : -1;
    $(`#pane-${t}`).hidden = t !== tab;
  }
  if (opts.focus) $(`#tab-${tab}`).focus();
  if (opts.reveal) {
    const box = $(".inspector").getBoundingClientRect();
    if (box.top > window.innerHeight - 80 || box.bottom < 0) $(".inspector").scrollIntoView({ behavior: reduced() ? "auto" : "smooth", block: "start" });
  }
}

export function initInspector(): void {
  for (const t of TABS)
    $(`#tab-${t}`).addEventListener("click", () => {
      setInspectorTab(t);
      onPick(t);
    });
  $("#insp-tabs").addEventListener("keydown", (e) => {
    const i = TABS.indexOf(current);
    let next = -1;
    if (e.key === "ArrowRight") next = (i + 1) % TABS.length;
    else if (e.key === "ArrowLeft") next = (i + TABS.length - 1) % TABS.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = TABS.length - 1;
    if (next < 0) return;
    e.preventDefault();
    setInspectorTab(TABS[next] as InspTab, { focus: true });
    onPick(TABS[next] as InspTab);
  });
  setInspectorTab("conclusion");
}

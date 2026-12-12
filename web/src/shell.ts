import { $, h } from "./dom";
import { icon, type IconName } from "./icons";
import { type InspTab, onInspectorPick, setInspectorTab } from "./inspector";

/**
 * The app shell: sidebar views, the top bar's search, and the New investigation dialog.
 * Views live in the URL hash so Back works and a link opens the same view; a run id stays in
 * the query string as before (?run=...).
 */

export type View = "overview" | "investigate" | "runs" | "docs" | "settings";
const VIEWS: Record<View, { label: string; icon: IconName }> = {
  overview: { label: "Overview", icon: "overview" },
  investigate: { label: "Investigation", icon: "pipeline" },
  runs: { label: "Run history", icon: "history" },
  docs: { label: "Docs", icon: "docs" },
  settings: { label: "Settings", icon: "settings" },
};
let current: View = "overview";
let onView: (v: View) => void = () => {};

export const currentView = (): View => current;
export function onViewChange(fn: (v: View) => void): void {
  onView = fn;
}

export function setView(view: View, opts: { tab?: InspTab; push?: boolean; focus?: boolean } = {}): void {
  current = view;
  for (const v of Object.keys(VIEWS) as View[]) $(`#view-${v}`).hidden = v !== view;
  markNav(view, opts.tab);
  $("#crumb").textContent = VIEWS[view].label;
  $("#crumb-ic").replaceChildren(icon(VIEWS[view].icon, 15));
  window.scrollTo({ top: 0 });
  if (opts.tab) setInspectorTab(opts.tab, { reveal: true });
  const hash = opts.tab === "actions" ? "#approvals" : `#${view}`;
  if (location.hash !== hash) history[opts.push === false ? "replaceState" : "pushState"](null, "", `${location.pathname}${location.search}${hash}`);
  if (opts.focus) $<HTMLElement>(`#view-${view} h1`)?.focus?.();
  onView(view);
}

/** Highlights the sidebar item for a view; Approvals is the investigation with its Actions tab open. */
function markNav(view: View, tab?: InspTab): void {
  for (const a of document.querySelectorAll<HTMLElement>(".side-nav .nav-item[data-view]")) {
    const on = a.dataset.view === view && (a.dataset.tab ? a.dataset.tab === tab : !(view === "investigate" && tab === "actions"));
    if (on) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
}

function fromHash(): { view: View; tab?: InspTab } {
  const id = location.hash.slice(1);
  if (id === "approvals") return { view: "investigate", tab: "actions" };
  return { view: id in VIEWS ? (id as View) : "overview" };
}

/* ---------- Dialog ---------- */

let lastFocus: HTMLElement | null = null;
let hideTimer = 0;
const reduced = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const focusables = (root: HTMLElement) =>
  [...root.querySelectorAll<HTMLElement>('button:not([disabled]), [href], input:not([disabled]), textarea, select, [tabindex]:not([tabindex="-1"])')].filter((el) => !el.closest("[hidden]") && el.offsetParent !== null);

export function openModal(): void {
  window.clearTimeout(hideTimer);
  lastFocus = document.activeElement as HTMLElement | null;
  const m = $("#modal");
  const scrim = $("#scrim");
  m.hidden = false;
  scrim.hidden = false;
  requestAnimationFrame(() => {
    m.classList.add("show");
    scrim.classList.add("show");
  });
  $("#app").inert = true;
  const f = focusables(m);
  (f.find((el) => el.getAttribute("aria-pressed") === "true") ?? f[0])?.focus();
}

export function closeModal(restore = true): void {
  const m = $("#modal");
  const scrim = $("#scrim");
  if (m.hidden) return;
  $("#app").inert = false;
  m.classList.remove("show");
  scrim.classList.remove("show");
  const hide = () => {
    m.hidden = true;
    scrim.hidden = true;
  };
  if (reduced()) hide();
  else hideTimer = window.setTimeout(hide, 160);
  if (restore) lastFocus?.focus();
}

const modalOpen = () => !$("#modal").hidden && $("#modal").classList.contains("show");

/* ---------- Search ---------- */

export interface SearchItem {
  kind: "incident" | "run";
  id: string;
  title: string;
  meta: string;
  run: () => void;
}
let source: () => SearchItem[] = () => [];
export function setSearchSource(fn: () => SearchItem[]): void {
  source = fn;
}

function initSearch(): void {
  const q = $<HTMLInputElement>("#global-q");
  const box = $("#search-results");
  let items: SearchItem[] = [];
  let active = 0;
  const close = () => {
    box.hidden = true;
    q.setAttribute("aria-expanded", "false");
    q.removeAttribute("aria-activedescendant");
  };
  const paint = () => {
    box.replaceChildren(
      ...(items.length
        ? items.map((it, i) => {
            const b = h(
              "button",
              { class: `sr-item${i === active ? " on" : ""}`, type: "button", role: "option", "aria-selected": String(i === active), id: `sr-${i}` },
              icon(it.kind === "run" ? "history" : "pipeline", 14),
              h("span", { class: "sr-t" }, it.title),
              h("span", { class: "sr-m" }, it.meta),
            );
            b.addEventListener("mousedown", (e) => e.preventDefault());
            b.addEventListener("click", () => choose(i));
            return b;
          })
        : [h("p", { class: "sr-empty" }, "No incident or run matches.")]),
    );
    if (items.length) q.setAttribute("aria-activedescendant", `sr-${active}`);
    else q.removeAttribute("aria-activedescendant");
  };
  const update = () => {
    const term = q.value.trim().toLowerCase();
    if (!term) return close();
    items = source()
      .filter((it) => `${it.title} ${it.id} ${it.meta}`.toLowerCase().includes(term))
      .slice(0, 8);
    active = 0;
    box.hidden = false;
    q.setAttribute("aria-expanded", "true");
    paint();
  };
  const choose = (i: number) => {
    const it = items[i];
    if (!it) return;
    q.value = "";
    close();
    q.blur();
    it.run();
  };
  q.addEventListener("input", update);
  q.addEventListener("focus", update);
  q.addEventListener("blur", close);
  q.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!items.length) return;
      active = (active + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length;
      paint();
    } else if (e.key === "Enter") {
      e.preventDefault();
      choose(active);
    } else if (e.key === "Escape") {
      q.value = "";
      close();
      q.blur();
    }
  });
  document.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      q.focus();
      q.select();
    }
  });
}

/* ---------- Sidebar ---------- */

const SIDE_KEY = "ledgerline.sidebar";

function setCollapsed(on: boolean): void {
  $("#app").classList.toggle("collapsed", on);
  const t = $("#side-toggle");
  t.setAttribute("aria-expanded", String(!on));
  t.setAttribute("aria-label", on ? "Expand the sidebar" : "Collapse the sidebar");
  localStorage.setItem(SIDE_KEY, on ? "1" : "0");
}

export function initShell(): void {
  $("#side-toggle").replaceChildren(icon("panel", 16));
  $("#modal-close").replaceChildren(icon("close", 16));
  $("#agents-prev").replaceChildren(icon("left", 15));
  $("#agents-next").replaceChildren(icon("right", 15));
  // The rail and collapsed sidebar show icons only; the label stays as the accessible name and a tooltip.
  for (const item of document.querySelectorAll<HTMLElement>(".side-nav .nav-item")) {
    const label = item.querySelector(".ni-l")?.textContent;
    if (label && !item.title) item.title = label;
  }
  setCollapsed(localStorage.getItem(SIDE_KEY) === "1");
  $("#side-toggle").addEventListener("click", () => setCollapsed(!$("#app").classList.contains("collapsed")));

  document.addEventListener("click", (e) => {
    const a = (e.target as HTMLElement).closest<HTMLElement>("[data-view]");
    if (!a || a.tagName === "SECTION") return;
    e.preventDefault();
    setView(a.dataset.view as View, { tab: a.dataset.tab as InspTab | undefined });
  });
  // The skip link targets #main: move focus there and keep the current view and URL.
  $(".skip").addEventListener("click", (e) => {
    e.preventDefault();
    $("#main").focus();
  });
  window.addEventListener("popstate", () => {
    const r = fromHash();
    setView(r.view, { tab: r.tab, push: false });
  });

  $("#scrim").addEventListener("click", () => closeModal());
  $("#modal-close").addEventListener("click", () => closeModal());
  $("#modal-cancel").addEventListener("click", () => closeModal());
  document.addEventListener("keydown", (e) => {
    if (!modalOpen()) return;
    if (e.key === "Escape") {
      e.preventDefault();
      closeModal();
    } else if (e.key === "Tab") {
      const f = focusables($("#modal"));
      if (!f.length) return;
      const first = f[0] as HTMLElement;
      const last = f[f.length - 1] as HTMLElement;
      if (!$("#modal").contains(document.activeElement)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      } else if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  });
  onInspectorPick((tab) => {
    if (current !== "investigate") return;
    markNav("investigate", tab);
    const hash = tab === "actions" ? "#approvals" : "#investigate";
    if (location.hash !== hash) history.replaceState(null, "", `${location.pathname}${location.search}${hash}`);
  });
  initSearch();
  const r = fromHash();
  setView(r.view, { tab: r.tab, push: false });
}

import { h } from "./dom";

/**
 * Notices for things the page cannot show where they happened: a citation that points at no
 * receipt, a clipboard the browser refused. Successful actions stay silent because their result
 * is already on screen. Older notices tuck behind the newest one and fan out on hover or focus.
 */

export interface ToastOptions {
  tone?: "info" | "ok" | "warn" | "error";
  message: string;
  action?: { label: string; run: () => void };
}

const DWELL_MS = 5500;
const MAX = 4;
let region: HTMLElement | null = null;
let paused = false;

function ensureRegion(): HTMLElement {
  if (region) return region;
  region = h("section", { class: "toasts", "aria-label": "Notifications", "aria-live": "polite" });
  const pause = (on: boolean) => () => {
    paused = on;
    region?.classList.toggle("open", on);
  };
  region.addEventListener("pointerenter", pause(true));
  region.addEventListener("pointerleave", pause(false));
  region.addEventListener("focusin", pause(true));
  region.addEventListener("focusout", (e) => {
    if (!region?.contains(e.relatedTarget as Node | null)) pause(false)();
  });
  document.body.append(region);
  return region;
}

/** Newest is index 0. Collapsed: each older notice peeks 7px above the one in front. Open: a plain column. */
function layout(): void {
  if (!region) return;
  const items = [...region.querySelectorAll<HTMLElement>(".toast:not(.leaving)")].reverse();
  let y = 0;
  items.forEach((el, i) => {
    el.style.setProperty("--y-open", `${-y}px`);
    el.style.setProperty("--y-shut", `${-i * 7}px`);
    el.style.setProperty("--s-shut", String(Math.max(0.88, 1 - i * 0.04)));
    el.style.zIndex = String(MAX - i);
    el.classList.toggle("buried", i >= 3);
    y += el.offsetHeight + 8;
  });
}

function dismiss(el: HTMLElement): void {
  if (el.classList.contains("leaving")) return;
  el.classList.add("leaving");
  layout();
  const gone = () => {
    el.remove();
    layout();
  };
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) gone();
  else el.addEventListener("animationend", gone, { once: true });
}

export function toast(opts: ToastOptions): void {
  const root = ensureRegion();
  const tone = opts.tone ?? "info";
  const close = h("button", { class: "btn btn-line small", type: "button", "aria-label": "Dismiss notification" }, "Dismiss");
  const el = h("div", { class: `toast ${tone}`, role: tone === "error" ? "alert" : "status" }, h("p", {}, opts.message));
  const actions = h("div", { class: "toast-actions" });
  if (opts.action) {
    const { label, run } = opts.action;
    const b = h("button", { class: "btn btn-line small", type: "button" }, label);
    b.addEventListener("click", () => {
      run();
      dismiss(el);
    });
    actions.append(b);
  }
  actions.append(close);
  el.append(actions);
  close.addEventListener("click", () => dismiss(el));
  root.append(el);
  const live = [...root.querySelectorAll<HTMLElement>(".toast:not(.leaving)")];
  if (live.length > MAX) dismiss(live[0] as HTMLElement);
  layout();

  // Errors wait for the reader; everything else leaves on its own, but never while being read.
  if (tone === "error") return;
  let left = DWELL_MS;
  let lastTick = performance.now();
  const tick = (now: number) => {
    if (!el.isConnected || el.classList.contains("leaving")) return;
    if (!paused) left -= now - lastTick;
    lastTick = now;
    if (left <= 0) dismiss(el);
    else requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

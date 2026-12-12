import { $, h } from "./dom";
import { icon, type IconName } from "./icons";

/** Light (default), dark or the system's choice. Kept in localStorage only. */

export type Theme = "light" | "dark" | "system";
const KEY = "ledgerline.theme";
const OPTIONS: [Theme, string, IconName][] = [
  ["light", "Light", "sun"],
  ["dark", "Dark", "moon"],
  ["system", "System", "monitor"],
];
const media = window.matchMedia("(prefers-color-scheme: dark)");

export const storedTheme = (): Theme => {
  const t = localStorage.getItem(KEY);
  return t === "dark" || t === "system" ? t : "light";
};

function resolved(t: Theme): "light" | "dark" {
  return t === "system" ? (media.matches ? "dark" : "light") : t;
}

export function applyTheme(t: Theme = storedTheme()): void {
  const r = resolved(t);
  document.documentElement.dataset.theme = r;
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", r === "dark" ? "#0b0f12" : "#f6f6f7");
  const state = document.getElementById("theme-state");
  if (state) state.textContent = OPTIONS.find((o) => o[0] === t)?.[1] ?? "";
  for (const b of document.querySelectorAll<HTMLButtonElement>("#theme-seg [data-theme]")) b.setAttribute("aria-checked", String(b.dataset.theme === t));
  document.dispatchEvent(new CustomEvent("themechange", { detail: r }));
}

export function setTheme(t: Theme): void {
  localStorage.setItem(KEY, t);
  applyTheme(t);
}

export function initTheme(): void {
  applyTheme();
  media.addEventListener("change", () => storedTheme() === "system" && applyTheme());
  // The sidebar item flips between light and dark; Settings offers System as well.
  $("#theme-toggle").addEventListener("click", () => setTheme(resolved(storedTheme()) === "dark" ? "light" : "dark"));
  const seg = $("#theme-seg");
  seg.replaceChildren(
    ...OPTIONS.map(([t, label, ic]) => {
      const b = h("button", { class: "seg-btn", type: "button", role: "radio", "data-theme": t, "aria-checked": "false" }, icon(ic, 14), label);
      b.addEventListener("click", () => setTheme(t));
      return b;
    }),
  );
  applyTheme();
}

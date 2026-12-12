import { CountUp } from "countup.js";

/** Shared motion helpers. Everything here steps aside when the reader asks for reduced motion. */

export const reducedMotion = (): boolean => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Reads a design token from the page, so charts follow the active theme. */
export const token = (name: string): string => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

const shown = new Map<string, number>();

/**
 * Writes a figure into el, counting from the last value shown under the same key. A figure that
 * did not change is written straight away, so repaints during a run never restart the count.
 */
export function countTo(el: HTMLElement, key: string, to: number): void {
  const from = shown.get(key);
  shown.set(key, to);
  if (from === undefined || from === to || reducedMotion()) {
    el.textContent = String(to);
    return;
  }
  const c = new CountUp(el, to, { startVal: from, duration: 0.6, useGrouping: true, useEasing: true });
  if (c.error) el.textContent = String(to);
  else c.start();
}

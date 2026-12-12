import { h } from "./dom";
import { icon } from "./icons";
import { toast } from "./toast";

/**
 * Copying values. The button itself is the feedback (it turns into a check for a moment) and a
 * polite live region says "Copied" for screen readers. Only a refused clipboard raises a notice.
 */

let live: HTMLElement | null = null;

export function announce(message: string): void {
  if (!live) {
    live = h("div", { class: "sr-only", "aria-live": "polite", role: "status" });
    document.body.append(live);
  }
  live.textContent = "";
  window.setTimeout(() => {
    if (live) live.textContent = message;
  }, 30);
}

export function copyText(text: string, onDone: () => void): void {
  const refused = () => toast({ tone: "error", message: "The browser did not allow copying to the clipboard." });
  if (!navigator.clipboard) return refused();
  navigator.clipboard.writeText(text).then(() => {
    onDone();
    announce("Copied");
  }, refused);
}

export function copyIconButton(get: () => string, label: string): HTMLButtonElement {
  const b = h("button", { class: "icon-btn", type: "button", "aria-label": label, title: label }, icon("copy")) as HTMLButtonElement;
  let timer = 0;
  b.addEventListener("click", (e) => {
    e.stopPropagation();
    copyText(get(), () => {
      window.clearTimeout(timer);
      b.dataset.state = "copied";
      b.replaceChildren(icon("check"));
      timer = window.setTimeout(() => {
        delete b.dataset.state;
        b.replaceChildren(icon("copy"));
      }, 1600);
    });
  });
  return b;
}

/** A text button whose label reads Copied for a moment. */
export function copyTextButton(label: string, get: () => string, cls = "btn-line small"): HTMLButtonElement {
  const b = h("button", { class: cls, type: "button" }, icon("copy"), label) as HTMLButtonElement;
  let timer = 0;
  b.addEventListener("click", () =>
    copyText(get(), () => {
      window.clearTimeout(timer);
      b.dataset.state = "copied";
      b.replaceChildren(icon("check"), "Copied");
      timer = window.setTimeout(() => {
        delete b.dataset.state;
        b.replaceChildren(icon("copy"), label);
      }, 1600);
    }),
  );
  return b;
}

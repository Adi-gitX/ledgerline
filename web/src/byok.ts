import { $, button, h } from "./dom";

/**
 * Live LLM with the visitor's own key. The key lives only in this module's memory for the
 * life of the tab: never localStorage, sessionStorage, cookies or the URL. It leaves the
 * browser only as a request header on run requests.
 */
interface Byok {
  key: string;
  baseUrl: string;
  model: string;
}
let current: Byok | null = null;
const listeners: (() => void)[] = [];

const PRESETS: { label: string; baseUrl: string; model: string }[] = [
  { label: "OpenAI", baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini" },
  { label: "Groq", baseUrl: "https://api.groq.com/openai/v1", model: "llama-3.3-70b-versatile" },
  { label: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", model: "openai/gpt-4o-mini" },
];

export function byokHeaders(): Record<string, string> {
  if (!current) return {};
  return { "x-llm-api-key": current.key, "x-llm-base-url": current.baseUrl, "x-llm-model": current.model };
}

export const byokActive = (): { model: string } | null => (current ? { model: current.model } : null);
export const onByokChange = (fn: () => void): void => void listeners.push(fn);
const notify = () => listeners.forEach((fn) => fn());

export function renderByok(allowedHosts: string[], anyHost: boolean): void {
  const key = h("input", { type: "password", id: "byok-key", placeholder: "sk-...", autocomplete: "off", spellcheck: "false", "aria-label": "API key" }) as HTMLInputElement;
  const base = h("input", { type: "url", id: "byok-base", value: PRESETS[0]!.baseUrl, autocomplete: "off", spellcheck: "false", "aria-label": "Base URL" }) as HTMLInputElement;
  const model = h("input", { type: "text", id: "byok-model", value: PRESETS[0]!.model, autocomplete: "off", spellcheck: "false", "aria-label": "Model" }) as HTMLInputElement;
  const status = h("p", { class: "byok-status", role: "status" });
  const presets = h(
    "div",
    { class: "presets" },
    ...PRESETS.map((p) =>
      button(p.label, "mini", () => {
        base.value = p.baseUrl;
        model.value = p.model;
      }),
    ),
  );

  const setStatus = () => {
    status.textContent = current ? `On: runs use ${current.model} with your key. Clear it to return to simulation.` : "Off: runs use the server's mode.";
    status.className = "byok-status" + (current ? " on" : "");
  };

  const use = button("Use my key", "mini ok", () => {
    const k = key.value.trim();
    let url: URL;
    try {
      url = new URL(base.value.trim());
    } catch {
      status.textContent = "Base URL is not a valid URL.";
      return;
    }
    if (k.length < 8 || /\s/.test(k)) {
      status.textContent = "Paste a full API key (no spaces).";
      return;
    }
    if (url.protocol !== "https:") {
      status.textContent = "Base URL must use https.";
      return;
    }
    if (!anyHost && !allowedHosts.includes(url.hostname)) {
      status.textContent = `This server only allows: ${allowedHosts.join(", ")}.`;
      return;
    }
    current = { key: k, baseUrl: url.toString().replace(/\/$/, ""), model: model.value.trim() };
    key.value = "";
    setStatus();
    notify();
  });
  const clear = button("Clear key", "mini", () => {
    current = null;
    key.value = "";
    setStatus();
    notify();
  });

  $("#byok").replaceChildren(
    h("summary", {}, "Live LLM (bring your own key)"),
    h("p", { class: "hint" }, "Your key stays in this tab's memory and is sent only as a request header on runs you start. The server never stores, logs or returns it. Closing or reloading the tab forgets it."),
    presets,
    h("label", { class: "field" }, h("span", {}, "API key"), key),
    h("label", { class: "field" }, h("span", {}, "Base URL"), base),
    h("label", { class: "field" }, h("span", {}, "Model"), model),
    h("div", { class: "row" }, use, clear),
    status,
  );
  setStatus();
}

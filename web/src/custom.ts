import { INCIDENT_LIMITS as L, utf8Bytes } from "../../src/core/limits";
import { SAMPLE_INCIDENT } from "../../src/core/samples";
import { $, button, fmtKb, h } from "./dom";

/** The paste-your-own-incident form. Client-side checks mirror the server limits; the server stays the authority. */

type Field = "title" | "service" | "report" | "logs" | "metrics" | "deployNotes" | "runbook";
const inputs = {} as Record<Field, HTMLInputElement | HTMLTextAreaElement>;
let onValidity: (ok: boolean, reason: string) => void = () => {};

export function onCustomValidity(fn: (ok: boolean, reason: string) => void): void {
  onValidity = fn;
}

export function customPayload(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, el] of Object.entries(inputs)) {
    const v = k === "logs" || k === "metrics" || k === "deployNotes" || k === "runbook" ? el.value : el.value.trim();
    if (v.trim()) out[k] = v;
  }
  return out;
}

function validate(): void {
  const p = customPayload();
  const total = utf8Bytes(JSON.stringify(p));
  const meter = $("#custom-meter");
  const pct = Math.min(100, Math.round((total / L.bodyBytes) * 100));
  meter.textContent = `${fmtKb(total)} of ${fmtKb(L.bodyBytes)}`;
  meter.className = `meter${pct >= 100 ? " over" : pct >= 80 ? " near" : ""}`;
  ($("#custom-bar") as HTMLElement).style.transform = `scaleX(${pct / 100})`;
  let reason = "";
  if ((p.title ?? "").length < L.titleMin) reason = "Add a title (3+ characters).";
  else if ((p.report ?? "").length < L.reportMin) reason = "Add an incident report (20+ characters).";
  else if (!p.logs) reason = "Paste some log lines.";
  else if (utf8Bytes(p.logs) > L.logsBytes) reason = `Logs are over ${fmtKb(L.logsBytes)}.`;
  else if (p.logs.split(/\r?\n/).length > L.logLines) reason = `Logs are over ${L.logLines} lines.`;
  else if (p.logs.split(/\r?\n/).some((l) => l.length > L.lineChars)) reason = `A log line is over ${L.lineChars} characters.`;
  else if (total > L.bodyBytes) reason = `The incident is over ${fmtKb(L.bodyBytes)}.`;
  onValidity(!reason, reason);
}

function field(name: Field, label: string, opts: { area?: boolean; rows?: number; placeholder?: string; hint?: string; max?: number } = {}): HTMLElement {
  const el = (opts.area ? h("textarea", { rows: String(opts.rows ?? 4), spellcheck: "false", placeholder: opts.placeholder ?? "" }) : h("input", { type: "text", placeholder: opts.placeholder ?? "", ...(opts.max ? { maxlength: String(opts.max) } : {}) })) as
    | HTMLInputElement
    | HTMLTextAreaElement;
  el.id = `custom-${name}`;
  el.addEventListener("input", validate);
  inputs[name] = el;
  return h("label", { class: "field", for: el.id }, h("span", {}, label), el, opts.hint ? h("small", { class: "hint" }, opts.hint) : null);
}

export function loadSample(): void {
  inputs.title.value = SAMPLE_INCIDENT.title;
  inputs.service.value = "";
  inputs.report.value = SAMPLE_INCIDENT.report;
  inputs.logs.value = SAMPLE_INCIDENT.logs;
  inputs.metrics.value = SAMPLE_INCIDENT.metrics;
  inputs.deployNotes.value = SAMPLE_INCIDENT.deployNotes;
  inputs.runbook.value = SAMPLE_INCIDENT.runbook;
  ($("#custom-more") as HTMLDetailsElement).open = true;
  validate();
}

export function renderCustom(): void {
  const more = h(
    "details",
    { id: "custom-more" },
    h("summary", {}, "Metrics, deploy notes and runbook (optional, but they make a verified root cause possible)"),
    field("metrics", "Metrics", { area: true, rows: 4, placeholder: "timestamp,metric,value,unit\n2026-12-12T10:00:00Z,http_5xx_rate,0.3,percent", hint: "CSV with a header, '<ts> <name> <value>' lines, or a JSON array." }),
    field("deployNotes", "Deploy notes", { area: true, rows: 4, placeholder: "2026-12-12T09:58:00Z deployed checkout v42 (commit 1a2b3c4) by sam: raise timeouts\n- HTTP_TIMEOUT_MS=2000\n+ HTTP_TIMEOUT_MS=200", hint: "One deploy per line with a timestamp; '+ KEY=VALUE' and '- KEY=VALUE' lines attach a config diff to it." }),
    field("runbook", "Runbook", { area: true, rows: 3, placeholder: "Owner: checkout-oncall\nIf errors follow a deploy, roll it back first." }),
  );
  $("#custom").replaceChildren(
    h("p", { class: "hint" }, "Paste a real incident. It is turned into tool data and run through the exact same agents, verifier and policy engine."),
    button("Load a sample production crash", "btn-line", loadSample, { id: "load-sample" }),
    field("title", "Title", { placeholder: "Checkout failing after release", max: L.titleMax }),
    field("report", "Incident report", { area: true, rows: 3, placeholder: "What you would post in the incident channel: symptoms, start time, affected service." }),
    field("service", "Service (optional)", { placeholder: "Inferred from the logs and report if empty", max: L.serviceMax }),
    field("logs", "Logs", { area: true, rows: 7, placeholder: "2026-12-12T10:04:12Z ERROR [checkout] upstream timeout after 2000ms\n{\"ts\":\"2026-12-12T10:04:13Z\",\"level\":\"error\",\"msg\":\"payment provider timeout\"}", hint: "Plain text, logfmt or JSON lines. At least one line needs a timestamp; stack traces are folded into their error." }),
    more,
    h("div", { class: "meter-wrap" }, h("div", { class: "bar-track", "aria-hidden": "true" }, h("div", { id: "custom-bar" })), h("small", { id: "custom-meter", class: "meter" }, "")),
  );
  validate();
}

export const customFields = (): Record<Field, HTMLInputElement | HTMLTextAreaElement> => inputs;

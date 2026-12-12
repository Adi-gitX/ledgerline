import type { AgentName } from "../../src/core/types";
import type { AppConfig, ScenarioInfo } from "./api";
import { copyIconButton } from "./copy";
import { $, h } from "./dom";
import { FAULT_INFO } from "./faults";
import { STAGE_LABEL } from "./graph";
import { icon, type IconName } from "./icons";
import { AGENT_ORDER } from "./model";
import { reducedMotion } from "./motion";
import { AGENT_DESC } from "./overview";
import { SCORE_RULE } from "./result";

/**
 * The Docs view: how a run decides what to believe, and how to call Ledgerline from code. Lists
 * of incidents, faults and the active mode come from the server's own /api/config and
 * /api/scenarios; examples use this page's origin so they can be pasted as they are.
 */

const REPO = "https://github.com/Adi-gitX/ledgerline";

/** The MCP tools /mcp exposes. A test keeps this list in step with the server's MCP_TOOLS. */
export const MCP_TOOL_DOCS: { name: string; desc: string }[] = [
  { name: "list_incident_scenarios", desc: "Lists the bundled incidents and the failures that can be injected into a run." },
  { name: "triage_incident", desc: "Runs the whole pipeline on a bundled scenarioId or a pasted incident and returns only verified findings with their receipt citations, the policy decision per action, the ledger root and a run id." },
  { name: "verify_claim_against_receipts", desc: "The deterministic verifier as a service: send a claim, your own tool outputs and the quotes you rely on, get per-citation checks and a verdict. No model involved." },
];

interface Section {
  id: string;
  title: string;
  body: () => Node[];
}

const code = (text: string, label: string): HTMLElement =>
  h("div", { class: "doc-code" }, h("pre", { tabindex: "0", "aria-label": label }, h("code", { translate: "no" }, text)), copyIconButton(() => text, `Copy ${label}`));

const p = (...kids: (Node | string)[]): HTMLElement => h("p", {}, ...kids);
const c = (t: string): HTMLElement => h("code", { translate: "no" }, t);
const sentence = (t: string): string => (t ? `${t[0]?.toUpperCase()}${t.slice(1)}` : t);

function sections(cfg: AppConfig | null, scenarios: ScenarioInfo[], openSettings: () => void): Section[] {
  const origin = location.origin;
  const first = scenarios[0]?.id ?? "checkout-5xx";
  return [
    {
      id: "doc-how",
      title: "How a run works",
      body: () => [
        p("Seven agents work an incident in order. Four of them reason (a model, or deterministic heuristics in simulation mode); the verifier and the guardian are plain code that no model can talk past."),
        h(
          "ol",
          { class: "doc-agents" },
          ...AGENT_ORDER.map((a: AgentName) => h("li", {}, h("span", { class: `agent-ic a-${a}` }, icon(a, 13)), h("div", {}, h("strong", {}, STAGE_LABEL[a]), h("span", {}, AGENT_DESC[a])))),
        ),
        p("Every tool output is committed to an append-only ledger under a SHA-256 content id before any agent reads it. Agents cite evidence as a receipt id plus a verbatim quote, so every sentence in the conclusion can be traced to the line it came from."),
      ],
    },
    {
      id: "doc-verify",
      title: "What counts as verified",
      body: () => [
        p("A claim reaches the conclusion only if all of these hold. Rejected claims go back to the analyst with the reason, and are shown struck through, never as fact."),
        h(
          "ul",
          { class: "doc-rules" },
          ...[
            "Each quote appears verbatim in the receipt it cites.",
            "Every number in the claim appears in a verified quote.",
            "A named suspect deploy is itself quoted from a receipt.",
            "Verified quotes come from at least two different tools.",
          ].map((t) => h("li", {}, icon("pass", 14), t)),
        ),
        h("div", { class: "doc-callout" }, h("strong", {}, "Evidence weight"), h("span", {}, SCORE_RULE), code("min(1, 0.25 × distinct tools + 0.1 × passing quotes)", "evidence weight formula")),
        p("Five passing quotes from four tools give 0.25 × 4 + 0.1 × 5 = 1.50, capped at 1.00. If nothing verifies, the run is inconclusive and the reporter says so instead of guessing."),
      ],
    },
    {
      id: "doc-policy",
      title: "Policy gate",
      body: () => [
        p("The guardian sorts every proposed fix. Ledgerline never executes an action: it records decisions and rewrites the postmortem."),
        h(
          "dl",
          { class: "doc-policy" },
          ...(
            [
              ["approved", "Auto", "Reversible or read-only: paging on-call, toggling a feature flag, allowlisted read-only commands such as kubectl get."],
              ["gate", "Needs approval", "Changes production: a rollback of a deploy seen in a receipt, a KEY=VALUE config change, scaling within the replica cap. A named person approves with two presses."],
              ["blocked", "Blocked", "Destructive patterns (DROP TABLE, rm -rf, curl piped to a shell), deploys no receipt mentions, actions built on unverified findings, scaling past the cap. Nobody can approve these; the server answers 409."],
            ] as [IconName, string, string][]
          ).map(([ic, t, d]) => h("div", {}, h("dt", {}, icon(ic, 14), t), h("dd", {}, d))),
        ),
        p("Each decision is appended to a SHA-256 hash chain whose first link is the run's ledger root, so an approval is tied to the exact evidence it was made against. The server re-checks the chain on every read and refuses to append to a broken one."),
      ],
    },
    {
      id: "doc-faults",
      title: "Failure injections",
      body: () => [
        p("Pick any of these in the New investigation dialog to watch the guardrails work. They wrap whichever reasoner is active, simulated or live."),
        h(
          "ul",
          { class: "doc-faults" },
          ...(cfg?.faults ?? (Object.keys(FAULT_INFO) as (keyof typeof FAULT_INFO)[])).map((f) => {
            const info = FAULT_INFO[f];
            return h("li", {}, h("span", { class: "doc-fault-ic" }, icon(info?.icon ?? "warn", 15)), h("div", {}, h("strong", {}, info?.label ?? f), h("span", {}, sentence((info?.desc ?? f).replace(/^[^:]+:\s*/, ""))), c(f)));
          }),
        ),
      ],
    },
    {
      id: "doc-incidents",
      title: "Bundled incidents",
      body: () =>
        scenarios.length
          ? [
              p("Three incidents generated from a seeded random source, so every run is reproducible. Paste your own logs, deploy notes and metrics with the Paste your own tab."),
              h("ul", { class: "doc-incidents" }, ...scenarios.map((s) => h("li", {}, h("strong", {}, s.title), c(s.id), h("span", {}, s.report)))),
            ]
          : [p("The server did not return the bundled incidents. Reload once it is running.")],
    },
    {
      id: "doc-api",
      title: "HTTP API",
      body: () => [
        p("JSON in and out; runs can also stream every event as Server-Sent Events. Examples use this page's address."),
        h(
          "div",
          { class: "doc-table-wrap" },
          h(
            "table",
            { class: "doc-table" },
            h("thead", {}, h("tr", {}, h("th", { scope: "col" }, "Method"), h("th", { scope: "col" }, "Path"), h("th", { scope: "col" }, "What it does"))),
            h(
              "tbody",
              {},
              ...(
                [
                  ["GET", "/api/health", "Liveness and version"],
                  ["GET", "/api/config", "Mode, model, faults, store kind and input limits"],
                  ["GET", "/api/scenarios", "The bundled incidents"],
                  ["GET", "/api/runs/stream?scenario=ID&faults=a,b&pace=0", "Runs a bundled incident and streams every event"],
                  ["POST", "/api/runs", "Runs a bundled incident and returns all events plus the report"],
                  ["POST", "/api/runs/custom/stream", "Runs a pasted incident, streamed"],
                  ["GET", "/api/runs", "Runs created by this client (x-ledgerline-client header)"],
                  ["GET", "/api/runs/:runId", "A stored run with receipts and the re-checked audit chain"],
                  ["POST", "/api/runs/:runId/actions/:actionId/decision", "Approve or reject a gated action"],
                  ["POST", "/mcp", "Model Context Protocol, Streamable HTTP"],
                ] as const
              ).map(([m, path, d]) => h("tr", {}, h("td", {}, h("span", { class: `doc-method ${m.toLowerCase()}` }, m)), h("td", {}, c(path)), h("td", {}, d))),
            ),
          ),
        ),
        h("h3", {}, "Stream a run"),
        code(`curl -N "${origin}/api/runs/stream?scenario=${first}&faults=hallucinated_citation&pace=0"`, "stream a run command"),
        h("h3", {}, "Approve an action"),
        code(
          `curl -X POST ${origin}/api/runs/$RUN_ID/actions/$ACTION_ID/decision \\\n  -H 'content-type: application/json' \\\n  -d '{"decision":"approved","operator":"Adithya Kammati","note":"rollback is safe"}'`,
          "approve an action command",
        ),
        p("Errors: 400 for a bad body, 404 for an unknown run or action, 409 for blocked, auto or already decided actions (with the guardian's reasons), 413 past the body limit, 429 when rate limited."),
      ],
    },
    {
      id: "doc-mcp",
      title: "MCP server",
      body: () => [
        p("Any MCP client can call the pipeline and the verifier as tools. Add it to Claude Code:"),
        code(`claude mcp add --transport http ledgerline ${origin}/mcp`, "Claude Code command"),
        p("Or to any client that reads an mcpServers block (Claude Desktop, Cursor and others):"),
        code(JSON.stringify({ mcpServers: { ledgerline: { type: "http", url: `${origin}/mcp` } } }, null, 2), "MCP client configuration"),
        h("ul", { class: "doc-tools" }, ...MCP_TOOL_DOCS.map((t) => h("li", {}, c(t.name), h("span", {}, t.desc)))),
      ],
    },
    {
      id: "doc-modes",
      title: "Modes and your own key",
      body: () => {
        const live = cfg?.mode === "llm";
        const settings = h("button", { class: "btn btn-line small", type: "button" }, icon("settings", 13), "Open Settings");
        settings.addEventListener("click", openSettings);
        return [
          h(
            "p",
            { class: "doc-mode" },
            h("span", { class: `badge ${live ? "ok" : ""}` }, cfg ? (live ? `Live: ${cfg.model}` : "Simulation") : "Mode unknown"),
            cfg
              ? live
                ? " This server calls a model for the planner, investigator, analyst and remediator."
                : " No model key is configured, so deterministic heuristics stand in for the four reasoning agents. Tools, receipts, verification, retries and policy are the same code either way."
              : " The server did not answer.",
          ),
          p("Use your own OpenAI-compatible key from Settings. It stays in this tab's memory, is sent only with runs you start, and is redacted from every event; the server records only that a run used one."),
          p("Analytics are off unless the deployment sets a Cloudflare Web Analytics token. When on, the cookieless beacon counts page loads only: it is never loaded on run links, never told about navigation inside the app, and skipped when your browser asks not to be tracked. Settings says which applies to you."),
          settings,
        ];
      },
    },
    {
      id: "doc-more",
      title: "For language models and crawlers",
      body: () => [
        h(
          "ul",
          { class: "doc-links" },
          ...(
            [
              ["/llms.txt", "llms.txt", "A short plain-text map of the app, its docs and its API."],
              ["/llms-full.txt", "llms-full.txt", "The full reference in one file, generated from the code it describes."],
              [`${REPO}#readme`, "README", "Architecture, failure handling, deploy steps and limits."],
              [`${REPO}/blob/main/DESIGN.md`, "Design system", "Tokens, layout and accessibility rules for this interface."],
            ] as const
          ).map(([href, t, d]) => {
            const external = href.startsWith("http");
            return h("li", {}, h("a", { href, ...(external ? { target: "_blank", rel: "noopener" } : {}) }, t, external ? icon("external", 12) : null), h("span", {}, d));
          }),
        ),
      ],
    },
  ];
}

let rendered = false;

/** Builds the page once the config and incidents are known. Safe to call again after a reload of either. */
export function renderDocs(cfg: AppConfig | null, scenarios: ScenarioInfo[], openSettings: () => void): void {
  const list = sections(cfg, scenarios, openSettings);
  const toc = h(
    "nav",
    { class: "doc-toc", "aria-label": "On this page" },
    h("p", { class: "doc-toc-h" }, "On this page"),
    ...list.map((s) => {
      // Buttons, not hash links: the hash holds the current view.
      const b = h("button", { type: "button", "data-target": s.id }, s.title);
      b.addEventListener("click", () => {
        const target = document.getElementById(s.id);
        target?.scrollIntoView({ behavior: reducedMotion() ? "auto" : "smooth", block: "start" });
        target?.querySelector<HTMLElement>("h2")?.focus({ preventScroll: true });
      });
      return b;
    }),
  );
  const body = h(
    "div",
    { class: "doc-body" },
    ...list.map((s) => h("section", { class: "panel doc-section", id: s.id, "aria-labelledby": `${s.id}-h` }, h("h2", { id: `${s.id}-h`, tabindex: "-1" }, s.title), ...s.body())),
  );
  $("#docs").replaceChildren(toc, body);
  if (!rendered) {
    rendered = true;
    watchToc();
  }
}

/** Marks the section in view in the table of contents. */
function watchToc(): void {
  const seen = new Map<string, boolean>();
  const io = new IntersectionObserver(
    (entries) => {
      for (const e of entries) seen.set(e.target.id, e.isIntersecting);
      const current = [...document.querySelectorAll<HTMLElement>(".doc-section")].find((s) => seen.get(s.id));
      for (const b of document.querySelectorAll<HTMLElement>(".doc-toc button")) {
        if (current && b.dataset.target === current.id) b.setAttribute("aria-current", "true");
        else b.removeAttribute("aria-current");
      }
    },
    { rootMargin: "-80px 0px -55% 0px" },
  );
  const observe = () => document.querySelectorAll(".doc-section").forEach((s) => io.observe(s));
  observe();
  new MutationObserver(() => {
    io.disconnect();
    seen.clear();
    observe();
  }).observe($("#docs"), { childList: true });
}

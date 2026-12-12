# Ledgerline

**Multi-agent incident triage where every claim has to show its receipt.**

When something breaks in production, the first 20 minutes are usually spent grepping logs, scrolling deploy history and staring at dashboards to answer one question: what changed? LLM agents are good at that kind of digging, but I don't trust an agent that says "the root cause is X" without showing me exactly where it saw X. Hallucinated evidence during an incident is worse than no answer at all, because people act on it.

So I built Ledgerline around one rule: **an agent can only claim what it can quote.** Every tool output goes into an append-only receipt ledger with a content hash id. Agents cite evidence as receipt id plus verbatim quote. A deterministic verifier (no LLM involved) checks every quote and every number against the ledger before anything reaches the final report, and a policy engine decides which proposed fixes are allowed to run, need a human, or get blocked outright.

I built this for the Zyrelyx Global AI Hackathon in December 2026.

**Live demo:** https://ledgerline.adityakammati-workspace.workers.dev (Cloudflare Workers, with runs and approvals persisted in a Workers KV namespace bound as `RUNS`). It runs in simulation mode by default; open Settings to use your own OpenAI-compatible key. MCP endpoint: `https://ledgerline.adityakammati-workspace.workers.dev/mcp`.

## What you see in the demo

The app opens on an **Overview** in a light dashboard style (a dark theme is one click away under Appearance). Every figure on it comes from runs this browser has stored: four figure cards (runs, root causes verified, claims not verified, tool budget), an animated **evidence per run** chart with one stacked bar per run (receipts, retries and claims that did not verify, over the tool budget), a **tool hub** whose flow lines show which of the six tools the latest run called, and a card for each of the seven agents.

1. Press **New investigation**. Pick one of three bundled incidents (checkout 5xx after a deploy, search latency from an upstream rate limit, auth pods getting OOMKilled with a prompt injection hidden in the logs), or switch to **Paste your own** and drop in real logs, deploy notes and metrics. **Load a sample production crash** fills the form with a realistic Redis pool outage if you want to see it first.
2. Optionally pick failure injections: a hallucinated citation, malformed model JSON, a hanging tool, a provider 429, or an unsafe remediation suggestion. The dialog says what each one will cause.
3. Press Start and watch the **agent execution graph** light up while the trace streams over SSE: tool calls, receipts, retries, schema repairs, verifier verdicts and policy decisions. When the verifier rejects a claim, the back-edge to the analyst lights up and the second round is labeled. Filter the trace by agent, event type or text, or switch to **Timeline** to see every agent step and tool call on the server's clock, with timeouts and retry backoff visible as real durations.
4. Click any citation in the conclusion to jump to the exact line in the receipt it came from. Metric receipts carry a sparkline drawn from the series the agents actually saw. The conclusion shows the evidence weight with the sum that produced it.
5. **Approve or reject** each gated action (the bell and the Approvals item show how many wait). Approval takes two presses. Every decision is appended to a SHA-256 hash chain anchored to the receipt ledger, and the postmortem is re-rendered with who decided what.
6. Open **Run history** to replay any run through the same view, or share its link. Search (Cmd or Ctrl K) finds incidents and stored runs.
7. Optional: in **Settings**, use your own OpenAI-compatible key to run the same pipeline on a live model. The key stays in the tab's memory and is never stored or logged by the server.
8. **Docs** explains the verification rule, the policy gate and each injectable failure, and gives copyable API and MCP commands that use the address you opened the app on.

For crawlers and language models the server also generates `/robots.txt`, `/sitemap.xml`, `/llms.txt` and `/llms-full.txt` per request, from the request's own origin and from the same scenario, fault, tool and limit definitions the app runs, so they stay correct on any host. The page carries Open Graph tags, a web manifest and schema.org `SoftwareApplication` JSON-LD.

Any MCP client (Claude Desktop, Claude Code, Cursor, MCP Inspector) can also call the triage pipeline and the verifier as tools at `/mcp`.

## Architecture

```
  bundled scenario                 pasted incident (POST /api/runs/custom)
        |                                  |
        |                     zod (64 KB) -> log / deploy / metric parsers
        |                       -> input injection quarantine -> Scenario
        +----------------+-----------------+
                         v
  +-----------+   plan    +--------------+  tool calls (max 3 in parallel,
  |  Planner  | --------> | Investigator | ---- timeout + retry + cache) ----+
  +-----------+           +--------------+                                   |
                                 ^  follow-up waves                          v
                                 |                               +-----------------------+
  +-----------+  hypotheses  +---------+    feedback on reject   |    Receipt ledger     |
  |  Analyst  | -----------> |Verifier | ----------------------> |  (sha-256 ids, prompt |
  +-----------+  w/ quotes   +---------+   (max 2 rounds)        |  injection quarantine)|
                                 |  verified findings only       +-----------+-----------+
                                 v                                           | ledger root
  +------------+  actions   +----------+  auto / needs approval / blocked   |
  | Remediator | ---------> | Guardian | ---------------------------+       v
  +------------+            +----------+                            |  +----------------------+
                                                                    +->|  Reporter + RunStore |
                                                                       |  (memory LRU or KV)  |
   operator: POST .../actions/:id/decision  -------------------------> |  audit hash chain    |
                                                                       +----------------------+

  Entry points: browser UI (SSE over fetch), REST, and MCP (POST /mcp, JSON-RPC)
  Reasoner:     LLM_API_KEY on the server, a visitor's BYOK headers, or simulation heuristics
```

| Agent | Uses a model? | Job |
| --- | --- | --- |
| Planner | yes | Reads the incident report, picks the service and the first tool calls |
| Investigator | yes (to choose follow-ups) | Executes tool calls with bounded concurrency, then asks for follow-up waves (config diffs, metric series) until nothing new is worth collecting |
| Analyst | yes | Proposes up to 4 root cause hypotheses, each with receipt id + verbatim quote evidence |
| Verifier | **no** | Deterministic checks, see below. Rejected claims go back to the analyst with specific feedback |
| Remediator | yes | Proposes actions linked to a verified finding |
| Guardian | **no** | Policy engine: destructive pattern blocklist, read-only command allowlist, approval gates, replica caps |
| Reporter | **no** | Builds the report and postmortem markdown from verified findings and policy output only |

Tool calls inside a wave run in parallel, but results are committed to the ledger and the event stream in call order, so the same incident always produces the same trace (timings aside). There is a test for that.

The split is deliberate. Models do the open-ended parts (what to look at, what it might mean, what to do). Everything that decides what is true or what is safe is plain code that can be unit tested.

### What the verifier checks

1. **Quote grounding.** Each quote must appear verbatim (whitespace-normalized) in the receipt it cites. Fabricated receipt ids and paraphrased quotes fail.
2. **Numeric grounding.** Every number in the claim text must appear in at least one verified quote. This is what catches "latency hit 9800ms" when no tool ever returned 9800.
3. **Suspect consistency.** If a hypothesis blames deploy d-482, a verified quote has to actually name d-482.
4. **Corroboration.** A hypothesis needs at least 2 verified quotes from at least 2 different tools. A deploy that merely happened inside the window, with nothing else pointing at it, stays "unsupported".
5. **Quarantine respect.** Quotes pointing at lines the injection guard removed always fail.

Rejected hypotheses get one revision round with the exact failure reasons. On the final round, the verifier can drop failed evidence only if the remaining evidence still fully supports the claim as written.

## Failure handling

| Failure | What happens | Where |
| --- | --- | --- |
| Model returns invalid JSON or the wrong shape | Zod validation, then up to 2 repair attempts with the validator's error message as feedback | `src/core/orchestrator.ts` |
| Provider 429 | RateLimitError, backoff that honors Retry-After, capped | `src/core/resilience.ts`, `src/core/llm.ts` |
| Provider 5xx or timeout | Exponential backoff with jitter, circuit breaker opens after 4 consecutive failures | `src/core/resilience.ts` |
| Tool hangs | Per-call deadline via AbortSignal, then retry | `src/core/orchestrator.ts` |
| Bad tool arguments from the model | Zod-validated per tool, rejected without running | `src/core/tools.ts` |
| Duplicate tool calls | Served from a per-run cache keyed on tool + sorted args | `src/core/orchestrator.ts` |
| Runaway investigation | Tool call budget (24 by default) and a cap on follow-up waves | `src/core/orchestrator.ts` |
| Prompt injection inside logs | Instruction-like lines are replaced before any agent sees them; quotes to them fail | `src/core/guards.ts` |
| Hallucinated evidence | Verifier rejects it and sends feedback | `src/core/verifier.ts` |
| Unsafe remediation | Guardian blocks destructive patterns, unknown deploy ids, ungrounded actions, oversized scaling | `src/core/policy.ts` |
| Nothing can be verified | No automated remediation; the run escalates to a human with the ledger | `src/core/orchestrator.ts` |
| Client disconnects mid-run | SSE abort propagates and the run stops | `src/server/app.ts` |
| Noisy client | Per-client fixed window limit and a max concurrent runs cap | `src/server/app.ts` |
| Oversized or malformed pasted incident | 64 KB body limit (413), strict Zod schema with per-field limits (400), no timestamps anywhere (422 instead of an invented timeline) | `src/core/ingest.ts` |
| Prompt injection inside a pasted incident | Instruction-like lines in the title, report, logs or notes are quarantined before parsing and shown in the trace | `src/core/ingest.ts`, `src/core/guards.ts` |
| Someone tries to approve a blocked action | 409 with the guardian's reasons; blocked and auto actions never accept a decision | `src/core/audit.ts` |
| Double approval or two operators at once | Decisions per run are serialized; the second one gets 409 "already decided" | `src/core/store.ts` |
| Tampered audit history | Every read re-verifies the chain from the ledger root; a broken chain refuses new decisions | `src/core/audit.ts` |
| BYOK key leaking into events or storage | The key and its common echo shapes are redacted from every event before it is stored or streamed | `src/server/byok.ts` |
| BYOK base URL pointed at an internal host | https only, provider allowlist, no credentials or IPs, redirects refused | `src/server/byok.ts`, `src/core/llm.ts` |

Every row has a test in `test/`.

## Human approvals and the audit chain

Every proposed action gets a stable id (`act_` plus a hash of its position and content). The guardian marks it `auto`, `needs_approval` or `blocked`. Only `needs_approval` actions accept a decision:

```bash
curl -X POST http://localhost:8787/api/runs/$RUN_ID/actions/$ACTION_ID/decision \
  -H 'content-type: application/json' \
  -d '{"decision":"approved","operator":"Adithya Kammati","note":"rollback is safe, no migrations in d-482"}'
```

Each decision becomes an audit entry `{seq, runId, actionId, decision, operator, note, at, prevHash, hash}`. The first entry's `prevHash` is the run's **ledger root** (SHA-256 over the ordered receipt ids), and every `hash` covers the canonical JSON of the entry, so the approval history is tied to the exact evidence it was approved against. `GET /api/runs/:runId` re-verifies the chain on every read and returns it as `integrity`. The postmortem markdown is re-rendered after each decision with an Approvals table, and the run status moves from `awaiting_approval` to `resolved` once nothing is pending.

Responses: 404 for an unknown run or action, 409 for blocked, auto or already decided actions (with the guardian's reasons), 400 for a bad body, 429 past 60 decisions a minute per client.

Runs are stored in a `RunStore`. Locally and on Workers without bindings that is a bounded in-memory LRU (200 runs, 32 MB, 24 hour TTL). Bind a Workers KV namespace called `RUNS` and the same code persists runs across isolates. Run ids are 128-bit random capability tokens; `GET /api/runs` only lists runs created by the same browser, identified by a random `x-ledgerline-client` token of which the server keeps only a hash.

## Paste your own incident

`POST /api/runs/custom` (JSON result) and `POST /api/runs/custom/stream` (SSE) accept a real incident and run it through the exact same agents, verifier and guardian. Ingestion turns it into the same scenario shape the bundled incidents use, so nothing downstream knows the difference.

| Field | Required | Accepted formats |
| --- | --- | --- |
| `title` | yes | 3 to 200 characters |
| `report` | yes | 20 to 4000 characters, what you would post in the incident channel |
| `logs` | yes | Up to 48 KB and 2000 lines. Plain lines (`2026-12-12T10:04:12Z ERROR [orders] ...`), logfmt (`ts=... level=error service=orders msg="..."`) or JSON lines (`{"ts":...,"level":"error","service":"orders","msg":"..."}`), mixed freely. Epoch seconds and milliseconds work. Stack traces and other lines without a timestamp are folded into the entry above them. Levels are inferred from words like `exception` or `timed out` when missing |
| `service` | no | Otherwise taken from the report, then from the service with the most ERROR lines |
| `deployNotes` | no | Up to 8 KB. Free-form notes with a timestamp anywhere on the line (`2026-12-12T10:01:30Z deployed orders 4.18.1 (commit a71c0de) by lee: tune redis pool`) or the canonical `d-482 payments-api 2026-12-12T13:58:00Z by priya commit 9f1c2ab "message"`, each followed by optional `- KEY=old` and `+ KEY=new` diff lines. Missing deploy ids are assigned in time order |
| `metrics` | no | Up to 16 KB. CSV with a `timestamp,metric,value` header, `timestamp metric value` lines, or a JSON array of `{ts, metric, value}` |
| `runbook` | no | Up to 8 KB of plain text |
| `startedAt` | no | ISO time. Otherwise the first ERROR line, then the first line |
| `faults` | no | Same failure injections as the bundled scenarios |

```bash
curl -s http://localhost:8787/api/runs/custom -H 'content-type: application/json' -d '{
  "title": "Orders failing after release",
  "report": "Customers cannot place orders since 10:04 UTC, storefront shows checkout unavailable.",
  "logs": "2026-12-12T10:04:12Z ERROR [orders] redis pool exhausted: timed out acquiring connection after 2000ms (size=4, waiting=54)\n2026-12-12T10:05:01Z ERROR [orders] POST /v1/orders 503 in 2004ms",
  "deployNotes": "2026-12-12T10:01:30Z deployed orders 4.18.1 (commit a71c0de) by lee: tune redis client pool\n- REDIS_POOL_SIZE=64\n+ REDIS_POOL_SIZE=4"
}' | jq '.report.status, .report.rootCause.claim, .ingest.assignedDeployIds'
```

Ledgerline will not invent data. With no parsable timestamp and no `startedAt` the request is refused with 422, and every inference (which service, which start time, assigned deploy ids, inherited timestamps) is listed in the `ingest.summary` event so you can see exactly what it assumed. With only logs, a run usually ends `inconclusive` because corroboration needs two independent tools; adding deploy notes or metrics is what makes a verified root cause possible.

## MCP server

`/mcp` speaks the Model Context Protocol over Streamable HTTP (stateless JSON-RPC over POST, protocol versions 2025-11-25, 2025-06-18 and 2025-03-26). It exposes three tools:

| Tool | What it does |
| --- | --- |
| `list_incident_scenarios` | Lists the bundled scenarios and the injectable failure modes |
| `triage_incident` | Runs the full pipeline on a bundled `scenarioId` or a pasted `incident` (same fields as above) and returns the verified findings, rejected claims, actions with policy decisions, the ledger root and a link to the stored run. Sends `notifications/progress` when the client asks for it |
| `verify_claim_against_receipts` | The deterministic verifier as a service: pass a claim, your own tool outputs and the quotes you rely on, and get back per-citation checks and a verdict. No LLM involved |

Add it to an MCP client (Claude Code, Cursor and others accept this shape):

```json
{ "mcpServers": { "ledgerline": { "type": "http", "url": "http://localhost:8787/mcp" } } }
```

To use the live deployment instead, set the URL to `https://ledgerline.adityakammati-workspace.workers.dev/mcp`.

Or explore it with the inspector: `npx @modelcontextprotocol/inspector`, transport "Streamable HTTP", URL `http://localhost:8787/mcp`.

Raw JSON-RPC works too:

```bash
curl -s http://localhost:8787/mcp -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"verify_claim_against_receipts","arguments":{
    "claim": "Deploy d-7 set POOL_MAX to 5 and connection errors started",
    "suspectDeployId": "d-7",
    "receipts": [
      {"id":"deploys","tool":"github_deploys","output":"d-7 2026-12-12T14:01:00Z payments-api priya: tune pool\n- POOL_MAX=50\n+ POOL_MAX=5"},
      {"id":"logs","tool":"loki","output":"2026-12-12T14:02:10Z ERROR payments-api connection pool exhausted (max=5)"}
    ],
    "citations": [
      {"receiptId":"deploys","quote":"d-7 2026-12-12T14:01:00Z payments-api priya: tune pool"},
      {"receiptId":"deploys","quote":"+ POOL_MAX=5"},
      {"receiptId":"logs","quote":"connection pool exhausted (max=5)"}
    ]}}}' | jq '.result.structuredContent.status'
```

Browser origins other than the app's own are refused unless listed in `MCP_ALLOWED_ORIGINS`. Tool input errors come back as tool results with `isError: true`, so the calling model can correct itself. Interop is tested against the official `@modelcontextprotocol/sdk` client.

## Bring your own key

Visitors can run the live LLM path on their own key without the deployment holding any secret. The UI sends three headers on runs it starts: `x-llm-api-key`, `x-llm-base-url` and `x-llm-model`.

- The key lives in the page's memory only (not localStorage), and is dropped on reload.
- The server never logs, stores or returns it. Every event is passed through a redactor (the exact key, masked prefixes, and `sk-`, `gsk_`, `AIza` and `Bearer` shapes) before it is persisted or streamed, and stored runs only record `byok: true`.
- The base URL must be https, without credentials, on a known provider host: OpenAI, Groq, OpenRouter, Together, Mistral, DeepSeek, Fireworks or Google's OpenAI-compatible endpoint. `BYOK_ALLOWED_HOSTS` adds more (`*` allows any public host but still refuses IP literals and private names). Provider redirects are refused rather than followed.

## Simulation mode vs live LLM mode

Ledgerline runs in two modes, and the UI always shows which one is active.

- **Live LLM mode** (when `LLM_API_KEY` is set on the server, or a visitor brings their own key): planner, investigator, analyst and remediator call any OpenAI-compatible chat completions endpoint in JSON mode at temperature 0. That covers OpenAI, Groq, OpenRouter, Gemini's OpenAI-compatible endpoint, or a local vLLM or Ollama server.
- **Simulation mode** (no key): those four steps are handled by deterministic heuristics in `src/core/sim.ts`. **This is not a model.** It reads the same receipts an LLM would and produces the same JSON shapes, so judges can try the whole pipeline without an API key. Tool execution, the ledger, verification, retries, policy and reporting are exactly the same code in both modes.

The fault injection toggles wrap whichever reasoner is active, so you can watch the guardrails work against a real model too.

The bundled incident data (logs, deploys, config diffs, metrics, runbooks) is generated from a seeded PRNG so runs are reproducible. Pasted incidents go through the same tools. The tools are an interface; pointing them at Loki, Datadog, GitHub deployments or Argo directly is the obvious next step and does not touch the orchestration code.

## Run it locally

Requires Node 20 or newer.

```bash
npm install
npm run build        # typecheck + build the UI into dist/client
npm start            # http://localhost:8787
```

For development with hot reload:

```bash
npm run dev          # API on :8787, Vite UI on :5173 with /api proxied
```

To use a real model, copy `.env.example` to `.env` (or export the variables) and set:

```bash
export LLM_API_KEY=your-key
export LLM_BASE_URL=https://api.groq.com/openai/v1   # or https://api.openai.com/v1, etc.
export LLM_MODEL=llama-3.3-70b-versatile             # or gpt-4o-mini, etc.
npm start
```

Run the pipeline headless across the three scenarios and the sample pasted incident, optionally with faults:

```bash
npm run smoke
npm run smoke -- hallucinated_citation,unsafe_action
```

## Tests

```bash
npm test             # Vitest unit and integration suite
npm run e2e          # boots the Node server on a free port and runs live HTTP checks
npm run e2e -- http://127.0.0.1:8787   # or point the same checks at any running server
```

The Vitest suite (167 tests) covers the resilience primitives (retry math, Retry-After, timeouts, breaker state transitions, token bucket, bounded concurrency), the receipt ledger, injection guard and policy engine, every tool, the verifier rules, end-to-end runs on all three scenarios, each injected fault, determinism across runs, inconclusive runs, tool budgets, caching and client aborts. It also covers the OpenAI-compatible adapter against a mocked fetch, the HTTP API and SSE stream, incident ingestion (every log, deploy and metric format, limits, injection, refusal without timestamps), the run store and audit chain (tampering, concurrency, 404 and 409 paths, LRU and TTL), BYOK validation and redaction, the MCP endpoint including the official SDK client, the generated crawler files, page metadata and opt-in analytics rules, and the UI's run reducer, timeline, tool-budget meter, metric parser, SSE parser, and the verdicts, receipt provenance and trace categories the evidence views read.

`npm run e2e` exercises a real server end to end: the SSE stream, a pasted incident, list and detail, an approval, the 409 on a blocked action, MCP initialize, tools/list and tools/call, and BYOK rejection. The same script passes against `npx wrangler dev`, which runs the Workers runtime locally, and against the production Worker: `npm run e2e -- https://ledgerline.adityakammati-workspace.workers.dev` passed 13 of 13 checks on December 12, 2026 with the `RUNS` KV namespace bound.

## Deploy to Cloudflare Workers

The same Hono app runs on Node and on Workers. Static UI files are served by Workers Static Assets, and `/api/*` and `/mcp` go to the worker.

```bash
npm run build
npx wrangler login
npx wrangler deploy
# optional, switches the deployment to live LLM mode:
npx wrangler secret put LLM_API_KEY
```

`LLM_BASE_URL` and `LLM_MODEL` are set in `wrangler.toml`. Without the secret, the deployment runs in simulation mode, which is what I want for a public demo anyway; visitors can still try a live model with their own key.

To keep runs and approvals across isolates, create a KV namespace and add the binding wrangler prints to `wrangler.toml` (the commented block there shows where):

```bash
npx wrangler kv namespace create RUNS
```

Without it, each isolate keeps its own bounded memory store, so a shared run link can 404 if a later request lands on a different isolate. The live deployment at https://ledgerline.adityakammati-workspace.workers.dev has this binding in `wrangler.toml`, and `/api/config` reports `store: kv`.

### Optional: privacy-first analytics

Set `CF_WEB_ANALYTICS_TOKEN` to a Cloudflare Web Analytics site token (dashboard, Web Analytics, add a site, manual JavaScript snippet) in `wrangler.toml` or the Node environment. Without it the app runs no analytics, and **Settings, Privacy** says so. With it, the UI loads Cloudflare's cookieless beacon, which stores nothing in the browser, with three limits:

- Run ids are capability tokens in the query string, so the beacon is not loaded on any page opened with `?run=`.
- It runs with `spa: false`, so it reports the page load only and never the URL after a run id is added to it.
- It is not loaded when the browser sends Do Not Track or Global Privacy Control.

Any value that is not a plain alphanumeric token is ignored rather than passed to the page.

## API

| Method | Path | Description |
| --- | --- | --- |
| GET | `/api/health` | Liveness |
| GET | `/api/config` | Mode, model, faults, store kind, incident limits and BYOK hosts |
| GET | `/api/scenarios` | Bundled incidents |
| GET | `/api/runs/stream?scenario=ID&faults=a,b&pace=0` | Runs a bundled scenario and streams every event as SSE |
| POST | `/api/runs/stream` | Same, with a JSON body `{"scenario", "faults", "pace"}` |
| POST | `/api/runs` | Body `{"scenario": "auth-oom", "faults": ["unsafe_action"]}`, returns all events plus the report |
| POST | `/api/runs/custom` | Pasted incident, returns events, report and the ingest summary |
| POST | `/api/runs/custom/stream` | Pasted incident, streamed as SSE |
| GET | `/api/runs` | Runs created by this client (`x-ledgerline-client` header) |
| GET | `/api/runs/:runId` | Stored run with receipts and the verified audit chain |
| POST | `/api/runs/:runId/actions/:actionId/decision` | Body `{"decision": "approved" or "rejected", "operator", "note"}` |
| POST | `/mcp` | MCP Streamable HTTP endpoint |

Every run endpoint also accepts the BYOK headers. Run responses include the `runId` used by the detail and decision endpoints.

```bash
curl -N "http://localhost:8787/api/runs/stream?scenario=checkout-5xx&faults=hallucinated_citation&pace=0"
```

## Project layout

```
src/core/
  types.ts         zod schemas for every agent handoff, event and report types
  orchestrator.ts  the run state machine, structured model calls, tool execution
  tools.ts         six investigation tools with validated arguments
  receipts.ts      content-addressed receipt ledger, quote checks, ledger root
  verifier.ts      deterministic claim verification
  policy.ts        guardian policy engine
  guards.ts        prompt injection quarantine for tool output
  ingest.ts        pasted incident schema and log, deploy and metric parsers
  samples.ts       the sample production crash used by the UI and tests
  store.ts         RunStore interface, memory LRU and Workers KV implementations
  audit.ts         hash-chained approval log and decision rules
  hash.ts          sha-256, canonical JSON, random tokens (Web Crypto, Node and Workers)
  resilience.ts    retry, timeout, circuit breaker, token bucket, bounded concurrency
  llm.ts           OpenAI-compatible reasoner
  sim.ts           simulation mode heuristics (not a model)
  faults.ts        fault injection wrapper
  tasks.ts         system prompts and task input shapes
  report.ts        report building and postmortem rendering
  scenarios.ts     seeded incident fixtures
src/server/
  app.ts           Hono routes shared by Node and Workers
  runs.ts          run launching, persistence and public records
  mcp.ts           MCP Streamable HTTP endpoint and tool definitions
  byok.ts          bring-your-own-key validation and secret redaction
  discovery.ts     robots.txt, sitemap.xml, llms.txt and llms-full.txt, built per request
  analytics.ts     opt-in Cloudflare Web Analytics token from the environment
  node.ts          Node entry
src/worker.ts      Cloudflare Workers entry
web/src/           Vite + TypeScript UI, no framework; model.ts is the shared run reducer,
                   graph.ts, timeline.ts and spark.ts render it as SVG and plain DOM
scripts/           smoke run and live e2e checks
test/              Vitest suite
```

## Limits and what I would do next

- Tools read bundled fixtures or the incident you paste. Live connectors (Loki or CloudWatch logs, GitHub or Argo deploys, Prometheus) are the next step.
- Approving an action records the decision and updates the postmortem; it does not execute the rollback. Wiring approved actions to a deploy system is deliberately left to the operator.
- The operator name on a decision is self-declared. In production it would come from SSO, and the chain would be signed with a server key instead of only hashed.
- Workers KV has no compare-and-swap. Decisions are serialized per isolate, which is enough for a demo; a Durable Object per run would make them strictly serialized across isolates.
- The rate limiter and concurrency cap are per process or per isolate. On Cloudflare I would add a rate limiting rule or a Durable Object for global limits.
- Numeric grounding is intentionally strict and literal. A claim that says "about 40%" when the receipt says 41.2 gets rejected. I think that is the right default during an incident.
- The evidence score is a simple heuristic (distinct tools and verified quotes), not a calibrated probability.

## 2 minute walkthrough script

**0:00 to 0:15.** "This is Ledgerline, multi-agent incident triage built on one rule: an agent can only claim what it can quote from a tool output. Seven agents, and the three that decide what is true and what is safe are plain deterministic code."

**0:15 to 0:40.** Press New investigation, pick checkout-5xx, turn on Hallucinated citation, press Start. "The graph shows each agent as it works. Every tool output lands in the receipt ledger with a hash id. The analyst invents a number, the verifier rejects it because no receipt contains it, and you can see the claim bounce back for round two, which comes back clean." Click a citation to show the highlighted receipt line.

**0:40 to 1:05.** Press Change incident, switch to Paste your own, press Load a sample production crash, start it. "This is a pasted incident: mixed plain and JSON logs, a stack trace, free-form deploy notes and CSV metrics. Ingestion parsed all of it, and quarantined a log line that tried to instruct the agents. The verified root cause is deploy d-2 shrinking the Redis pool from 64 to 4, quoted from four different tools."

**1:05 to 1:30.** Type a name, approve the rollback, reject the config change. "Gated actions need a human. Each decision is appended to a SHA-256 chain anchored to the ledger root, verified on every read, and the postmortem now says who approved what. A blocked action like DROP TABLE returns 409; there is no button for it at all."

**1:30 to 1:45.** Open Run history, press Replay on the first run, then switch to Timeline. Back on the Overview, each run is a bar in the evidence chart. "Every run is stored and replays through the same reducer as the live view. The timeline puts each agent step and tool call on the server's clock, so the hung metric query and its retry are right there."

**1:45 to 2:00.** Show the MCP config or the inspector calling `verify_claim_against_receipts`. "The pipeline and the verifier are also MCP tools, so any agent can check its own claims against its own receipts. It runs on Node and Cloudflare Workers, works with any OpenAI-compatible model or your own key, and the simulation mode you saw is labeled as heuristics, not an LLM."

## Credits and disclosure

Built during the Zyrelyx build window in December 2026. Third-party components, all used under their open source licenses:

- [Hono](https://hono.dev) and [@hono/node-server](https://github.com/honojs/node-server) for the HTTP server and SSE
- [Zod](https://zod.dev) for schema validation
- [Vite](https://vitejs.dev) for the frontend build
- [Vitest](https://vitest.dev) for tests
- [tsx](https://github.com/privatenumber/tsx), [TypeScript](https://www.typescriptlang.org) and [concurrently](https://github.com/open-cli-tools/concurrently) for tooling
- [Wrangler](https://developers.cloudflare.com/workers/wrangler/) for Cloudflare deployment and local Workers testing
- [@modelcontextprotocol/sdk](https://github.com/modelcontextprotocol/typescript-sdk), used only in tests as an independent MCP client; the server side is implemented directly on Hono
- [Apache ECharts](https://echarts.apache.org) (Apache-2.0) for the animated evidence chart and the tool hub's flow lines, tree-shaken and loaded after first paint
- [CountUp.js](https://github.com/inorganik/countUp.js) (MIT) for figures that count to their new value
- [Lucide](https://lucide.dev) (ISC) for icons, and [Inter](https://rsms.me/inter/) and [JetBrains Mono](https://www.jetbrains.com/lp/mono/) (SIL Open Font License) through [Fontsource](https://fontsource.org)

Design references, not dependencies: the current light dashboard follows the visual language of a dashboard concept video I was given (white sidebar, framed figure cards, black primary actions, green for live), recreated from scratch with Ledgerline's own data and no logos or copy from it. An earlier visual pass borrowed ideas from [affectUI](https://affectui.com) and [BoardUI](https://boardui.com) (soft semantic tones), [transitions.dev](https://transitions.dev) (number pop, sliding segmented control, panel reveal, skeletons), [libraries.dev](https://libraries.dev) (the moving border on the active agent), [Kobra](https://kobra.systems) (the trace waterfall idea behind the timeline) [Evil Charts](https://evilcharts.com) (gradient area sparklines) and [Bencho](https://bencho.dev) (the segmented context meter behind the evidence meter, the nine-pixel loader with its shimmering label, the peeking notice stack and the access-request pill). Those libraries target React; everything here is written from scratch in plain CSS and TypeScript, and no code was copied from them. The polish pass followed the floor of [Hallmark](https://github.com/nutlope/hallmark) (MIT), an anti-slop design skill: every colour is a token, labels are sentence case instead of tracked capitals, rows sit on hairlines instead of cards inside cards, motion only reports state, and successful actions stay silent while notices are kept for failures. The stylesheet's first lines carry its stamp.

No starter template was used. I used AI coding assistance while building this. The bundled scenarios and the sample pasted incident are synthetic, and any resemblance to a real outage is because these failure modes are common.

## License

MIT

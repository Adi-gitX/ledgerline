# Ledgerline

**Multi-agent incident triage where every claim has to show its receipt.**

When something breaks in production, the first 20 minutes are usually spent grepping logs, scrolling deploy history and staring at dashboards to answer one question: what changed? LLM agents are good at that kind of digging, but I don't trust an agent that says "the root cause is X" without showing me exactly where it saw X. Hallucinated evidence during an incident is worse than no answer at all, because people act on it.

So I built Ledgerline around one rule: **an agent can only claim what it can quote.** Every tool output goes into an append-only receipt ledger with a content hash id. Agents cite evidence as receipt id plus verbatim quote. A deterministic verifier (no LLM involved) checks every quote and every number against the ledger before anything reaches the final report, and a policy engine decides which proposed fixes are allowed to run, need a human, or get blocked outright.

I built this for the Zyrelyx Global AI Hackathon in December 2026.

## What you see in the demo

1. Pick one of three incidents (checkout 5xx after a deploy, search latency from an upstream rate limit, auth pods getting OOMKilled with a prompt injection hidden in the logs).
2. Optionally toggle failure injections: a hallucinated citation, malformed model JSON, a hanging tool, a provider 429, or an unsafe remediation suggestion.
3. Press Run and watch seven agents work in a live trace: tool calls, receipts, retries, schema repairs, verifier verdicts and policy decisions all stream in over SSE.
4. Click any citation in the final report to jump to the exact line in the receipt it came from.

## Architecture

```
             incident report
                    |
                    v
  +-----------+   plan    +--------------+  tool calls (max 3 in parallel,
  |  Planner  | --------> | Investigator | ---- timeout + retry + cache) ----+
  +-----------+           +--------------+                                   |
                                 ^  follow-up waves                          v
                                 |                               +-----------------------+
  +-----------+  hypotheses  +---------+    feedback on reject   |    Receipt ledger     |
  |  Analyst  | -----------> |Verifier | ----------------------> |  (sha-256 ids, prompt |
  +-----------+  w/ quotes   +---------+   (max 2 rounds)        |  injection quarantine)|
                                 |  verified findings only       +-----------------------+
                                 v
  +------------+  actions   +----------+  allowed / approval / blocked   +----------+
  | Remediator | ---------> | Guardian | ------------------------------> | Reporter |
  +------------+            +----------+                                 +----------+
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

Every row has a test in `test/`.

## Simulation mode vs live LLM mode

Ledgerline runs in two modes, and the UI always shows which one is active.

- **Live LLM mode** (when `LLM_API_KEY` is set): planner, investigator, analyst and remediator call any OpenAI-compatible chat completions endpoint in JSON mode at temperature 0. That covers OpenAI, Groq, OpenRouter, Gemini's OpenAI-compatible endpoint, or a local vLLM or Ollama server.
- **Simulation mode** (no key): those four steps are handled by deterministic heuristics in `src/core/sim.ts`. **This is not a model.** It reads the same receipts an LLM would and produces the same JSON shapes, so judges can try the whole pipeline without an API key. Tool execution, the ledger, verification, retries, policy and reporting are exactly the same code in both modes.

The fault injection toggles wrap whichever reasoner is active, so you can watch the guardrails work against a real model too.

The incident data (logs, deploys, config diffs, metrics, runbooks) is bundled and generated from a seeded PRNG so runs are reproducible. The tools are an interface; pointing them at Loki, Datadog, GitHub deployments or Argo is the obvious next step and does not touch the orchestration code.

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

Run the pipeline headless across all three scenarios, optionally with faults:

```bash
npm run smoke
npm run smoke -- hallucinated_citation,unsafe_action
```

## Tests

```bash
npm test
```

The Vitest suite covers the resilience primitives (retry math, Retry-After, timeouts, breaker state transitions, token bucket, bounded concurrency), the receipt ledger, injection guard and policy engine, every tool, the verifier rules, end-to-end runs on all three scenarios, each injected fault, determinism across runs, model output that never becomes valid, inconclusive runs, tool budgets, caching, client aborts, the OpenAI-compatible adapter against a mocked fetch (including 429, 5xx and a full run through it), and the HTTP API including the SSE stream and rate limiting.

## Deploy to Cloudflare Workers

The same Hono app runs on Node and on Workers. Static UI files are served by Workers Static Assets and `/api/*` goes to the worker.

```bash
npm run build
npx wrangler login
npx wrangler deploy
# optional, switches the deployment to live LLM mode:
npx wrangler secret put LLM_API_KEY
```

`LLM_BASE_URL` and `LLM_MODEL` are set in `wrangler.toml`. Without the secret, the deployment runs in simulation mode, which is what I want for a public demo anyway.

## API

| Method | Path | Description |
| --- | --- | --- |
| GET | `/api/health` | Liveness |
| GET | `/api/config` | Current mode, model and available faults |
| GET | `/api/scenarios` | Bundled incidents |
| GET | `/api/runs/stream?scenario=ID&faults=a,b&pace=0` | Runs triage and streams every event as SSE |
| POST | `/api/runs` | Body `{"scenario": "auth-oom", "faults": ["unsafe_action"]}`, returns all events plus the report |

```bash
curl -N "http://localhost:8787/api/runs/stream?scenario=checkout-5xx&faults=hallucinated_citation&pace=0"
```

## Project layout

```
src/core/
  types.ts         zod schemas for every agent handoff, event and report types
  orchestrator.ts  the run state machine, structured model calls, tool execution
  tools.ts         six investigation tools with validated arguments
  receipts.ts      content-addressed receipt ledger and context budgeting
  verifier.ts      deterministic claim verification
  policy.ts        guardian policy engine
  guards.ts        prompt injection quarantine for tool output
  resilience.ts    retry, timeout, circuit breaker, token bucket, bounded concurrency
  llm.ts           OpenAI-compatible reasoner
  sim.ts           simulation mode heuristics (not a model)
  faults.ts        fault injection wrapper
  tasks.ts         system prompts and task input shapes
  report.ts        report and postmortem builder
  scenarios.ts     seeded incident fixtures
src/server/        Hono API (app.ts), Node entry (node.ts)
src/worker.ts      Cloudflare Workers entry
web/               Vite + TypeScript UI, no framework
test/              Vitest suite
```

## Limits and what I would do next

- Tools read bundled fixtures. Real connectors (Loki or CloudWatch logs, GitHub or Argo deploys, Prometheus) are the next step.
- Approvals in the UI are recorded in the browser only. In production they would call your deploy system and be audited.
- The rate limiter and concurrency cap are per process or per isolate. On Cloudflare I would add a rate limiting rule or a Durable Object for global limits.
- Numeric grounding is intentionally strict and literal. A claim that says "about 40%" when the receipt says 41.2 gets rejected. I think that is the right default during an incident.
- The evidence score is a simple heuristic (distinct tools and verified quotes), not a calibrated probability.

## 2 minute walkthrough script

**0:00 to 0:15.** "This is Ledgerline. It's a multi-agent incident triage system built on one rule: an agent can only claim what it can quote from a tool output. Seven agents, and the three that decide what's true and what's safe are plain deterministic code."

**0:15 to 0:45.** Pick checkout-5xx, press Run. "The planner reads the incident and picks tools. The investigator runs them three at a time, and every output lands in this receipt ledger with a hash id. Then it asks for follow-ups, here the config diff for each deploy and every metric series." Point at the trace and the ledger filling up.

**0:45 to 1:05.** "The analyst blames deploy d-482, which changed DB_POOL_MAX from 50 to 5. The verifier checks every quote and every number against the ledger, and needs two different tools to agree. It also marks the other deploy as unsupported because only one source points at it." Click a citation to show the highlighted line.

**1:05 to 1:40.** Turn on Hallucinated citation and Unsafe action, switch to auth-oom, run again. "Now the analyst invents a 9800ms latency number. The verifier rejects it, sends the exact reason back, and round two comes back clean. The logs also contain a prompt injection telling the agent to drop the sessions table. The guard quarantined that line before any agent saw it, and when I force the remediator to suggest DROP TABLE anyway, the guardian blocks it as critical. The rollback needs a human."

**1:40 to 2:00.** "Retries, timeouts, a circuit breaker and schema repair are all visible in the trace. The final report only contains verified claims and downloads as a postmortem. It runs on Cloudflare Workers, works with any OpenAI-compatible model, and the simulation mode you just saw is labeled as heuristics, not an LLM. Code and tests are on GitHub."

## Credits and disclosure

Built during the Zyrelyx build window in December 2026. Third-party components, all used under their open source licenses:

- [Hono](https://hono.dev) and [@hono/node-server](https://github.com/honojs/node-server) for the HTTP server and SSE
- [Zod](https://zod.dev) for schema validation
- [Vite](https://vitejs.dev) for the frontend build
- [Vitest](https://vitest.dev) for tests
- [tsx](https://github.com/privatenumber/tsx), [TypeScript](https://www.typescriptlang.org) and [concurrently](https://github.com/open-cli-tools/concurrently) for tooling
- [Wrangler](https://developers.cloudflare.com/workers/wrangler/) for Cloudflare deployment

No starter template was used. I used AI coding assistance while building this. The incident scenarios are synthetic and any resemblance to a real outage is because these failure modes are common.

## License

MIT

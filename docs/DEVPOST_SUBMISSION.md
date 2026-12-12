# Ledgerline: Devpost write-up

Multi-agent incident triage where every claim has to show its receipt.

Author: Adithya Kammati. Source: https://github.com/Adi-gitX/ledgerline

Live demo: https://ledgerline.adityakammati-workspace.workers.dev (Cloudflare Workers, runs and approvals stored in Workers KV). MCP endpoint: https://ledgerline.adityakammati-workspace.workers.dev/mcp

## Inspiration

The first twenty minutes of an outage are spent answering one question: what changed? LLM agents are good at that kind of digging, but an agent that says "the root cause is X" without showing where it saw X is dangerous during an incident, because people act on it. I wanted an agent system I would actually let near production, which meant the parts that decide what is true and what is safe could not be a model.

## What it does

Ledgerline runs seven agents over an incident: a planner, an investigator that calls tools in parallel, an analyst, a verifier, a remediator, a guardian and a reporter.

- Every tool output goes into an append-only **receipt ledger** under a SHA-256 content id.
- The analyst may only claim what it can quote: each piece of evidence is a receipt id plus a verbatim quote.
- A **deterministic verifier** (no LLM) checks every quote against its receipt, every number in a claim against the verified quotes, that a blamed deploy is actually quoted, and that at least two different tools agree. Rejected claims go back to the analyst with the exact reasons for one revision round.
- A **policy guardian** marks each proposed action as automatic, needing approval, or blocked (destructive patterns, unknown deploys, oversized scaling).
- Gated actions wait for a **human decision**. Each approval or rejection is appended to a SHA-256 hash chain whose first link is the ledger root, so the approval history is tied to the exact evidence it was approved against. The chain is re-verified on every read, and the postmortem is re-rendered with who approved what.

You can triage a bundled scenario or **paste a real incident**: mixed plain, logfmt and JSON logs, stack traces, free-form deploy notes with config diffs, CSV or JSON metrics and a runbook. Ingestion parses all of it into the same shape the tools read, quarantines lines that try to instruct the agents, and refuses to invent a timeline when there are no timestamps.

The same pipeline is exposed over **MCP** at `/mcp` (Streamable HTTP) as three tools: `list_incident_scenarios`, `triage_incident`, and `verify_claim_against_receipts`, which lets any agent check its own claims against its own tool outputs.

Visitors can **bring their own key** for any OpenAI-compatible provider. The key lives in the page's memory, is sent only as a request header, is never stored or logged, and is redacted from every event before it is persisted or streamed. Without a key, the four reasoning steps run on deterministic heuristics that are clearly labeled as simulation, not an LLM; everything else is the same code.

## How I built it

- **TypeScript end to end.** One Hono app serves both Node (`@hono/node-server`) and Cloudflare Workers. Zod validates every agent handoff, request body and tool argument.
- **Orchestrator** as an explicit state machine with bounded tool concurrency, per-call deadlines, retries with jittered backoff that honor Retry-After, a circuit breaker, a per-run tool cache and a tool budget. Results are committed in call order, so the same incident always produces the same trace.
- **Run store** behind an interface: a bounded in-memory LRU (200 runs, 32 MB, 24 hour TTL) by default, Workers KV when a `RUNS` binding exists. Decisions on a run are serialized. Run ids are 128-bit capability tokens, and listing is scoped to an anonymous per-browser token of which only a hash is stored.
- **MCP** implemented directly on Hono: stateless JSON-RPC over POST, protocol version negotiation, Origin checks, progress notifications over SSE, structured tool output. Interop is tested against the official `@modelcontextprotocol/sdk` client.
- **UI** in plain TypeScript with no framework, in a light dashboard style with a dark theme option. Live streaming (SSE parsed over fetch, since custom bodies and BYOK headers rule out EventSource) and replay of stored runs both feed one DOM-free reducer, so a replay cannot drift from what was shown live. An overview reads every figure from stored runs: figure cards, an animated Apache ECharts chart of receipts, retries and claims not verified per run, a tool hub whose flow lines show which tools the latest run called, and a card per agent. The investigation view drives an SVG agent graph with the verifier's back-edge, a filterable trace, a timeline of agent steps and real tool execution windows, metric sparklines parsed from receipt text, an evidence meter that counts budget slots, and the approval list with its audit chain. A Docs page explains the verification rule, the policy gate and each injectable failure, with API and MCP commands built from the app's own address, and the server generates robots.txt, sitemap.xml, llms.txt and llms-full.txt from the code they describe.

## Architecture

```
 bundled scenario / pasted incident --> ingestion (zod, parsers, quarantine)
        |
        v
 Planner -> Investigator (tools, parallel, retry, cache) -> Receipt ledger (sha-256)
                 ^                                              |
                 | follow-ups                                   | ledger root
 Analyst (cited hypotheses) <-> Verifier (deterministic)        v
        |                                              Reporter + RunStore
 Remediator -> Guardian (policy) --------------------> audit hash chain
                                                        ^
 operator decision (POST .../actions/:id/decision) -----+

 Entry points: browser UI, REST, MCP.  Reasoner: server key, visitor key, or simulation.
```

## Challenges

- **Making "verified" mean something.** Quote matching alone lets a model pair a real quote with an invented number, so the verifier also grounds every number in the claim and requires corroboration from two tools. Tuning that so honest claims pass and fabricated ones fail took most of the iteration.
- **Pasted data is messy.** Real incident text mixes formats, has stack traces between log lines, deploy notes with the timestamp in the middle, and sometimes instructions aimed at the model. The parser folds continuations, infers levels, assigns deploy ids in time order, and reports every assumption it made in an `ingest.summary` event instead of hiding it.
- **Secrets in a multi-tenant demo.** A visitor's key must never reach logs, storage or another visitor's view. Redaction happens at the single point where events leave the run, provider hosts are allowlisted, and redirects are refused so a base URL cannot be bounced somewhere internal.
- **Honest timing.** Tool results are emitted in call order after a whole wave, so their event time is not when the tool ran. Each result now carries its real start offset, which is what the timeline draws.

## Accomplishments

- 167 Vitest tests, including the hallucinated-citation recovery, tampered audit chains, concurrent decisions, every ingestion format, BYOK redaction and MCP interop with the official SDK client.
- 13 live end-to-end checks (`npm run e2e`) that pass against the Node server, `wrangler dev`, and the production Worker at https://ledgerline.adityakammati-workspace.workers.dev (13 of 13 on December 12, 2026, with the `RUNS` KV namespace bound).
- Worker bundle of 984 KiB (179 KiB gzipped) per `wrangler deploy --dry-run`, most of it Zod 4 and its message locales; `npm audit` reports no vulnerabilities. The UI ships 134 KB of JavaScript (47 KB gzipped) and 78 KB of CSS (18 KB gzipped), and loads the 179 KB gzipped ECharts chunk after first paint.
- No number on the page is invented: counters match the report's own stats (tested), sparklines are parsed from receipt text, the evidence meter counts budget slots from events (a refused call is flagged as not spending one), and the timeline uses the server's clock.

## What I learned

Splitting "what might be true" from "what is true" is the useful line for agent systems. Models are good at the first, and plain code is better at the second because it can be tested. The hash-chained approvals came from the same idea: if the evidence is content addressed, the decisions made on it should be too.

## What's next

- Live connectors for logs, deploys and metrics (Loki or CloudWatch, GitHub or Argo, Prometheus).
- Executing approved actions through a deploy system, with the operator identity coming from SSO and the chain signed by a server key.
- A Durable Object per run for strictly serialized decisions across Workers isolates.

## Built with

TypeScript, Hono, Zod, Vite, Vitest, Cloudflare Workers, Workers KV, Model Context Protocol, Server-Sent Events, Web Crypto. Apache ECharts and CountUp.js for the overview's charts and figures. Visual design references (not dependencies, no code copied): a dashboard concept video for the current light layout, affectUI, BoardUI, transitions.dev, libraries.dev, Kobra, Evil Charts, Bencho; the polish pass followed the Hallmark design skill (MIT).

## Run it

Requires Node 20 or newer.

```bash
npm install
npm run build
npm start                 # http://localhost:8787
npm test                  # unit and integration suite
npm run e2e               # live HTTP checks against a fresh server
```

Deploy to Cloudflare Workers:

```bash
npx wrangler login
npx wrangler deploy
npx wrangler kv namespace create RUNS   # optional, shares runs across isolates
```

The live deployment at https://ledgerline.adityakammati-workspace.workers.dev uses this setup with the `RUNS` binding in `wrangler.toml`, and runs in simulation mode unless a visitor brings their own key.

Connect an MCP client:

```json
{ "mcpServers": { "ledgerline": { "type": "http", "url": "http://localhost:8787/mcp" } } }
```

The README has the full API, input formats, security model, limits and a two minute walkthrough script.

## Disclosure

Built during the Zyrelyx build window in December 2026. I used AI coding assistance. The bundled scenarios and the sample pasted incident are synthetic. All third-party components are credited in the README.

# Ledgerline design system

Ledgerline is an instrument for engineers who want evidence before they act. The interface is built
around one idea, the chain of custody: every conclusion on screen can be followed back through the
verifier's checks to the exact receipt and quote it rests on. Anything that has not passed
verification is never styled as fact.

The material is Hallmark's **Vantage** theme (blue-black ground, steel ink, Geologica, hairlines,
one lime signal), translated from reality capture to incident investigation. The page is an app
screen, so Hallmark's app-screen rules apply: no hero, no marketing sections, density is the design,
and every region that loads data has a loading, empty, error and full state.

This file is the contract. `web/src/styles.css` implements it, and its first lines carry the
Hallmark stamp.

## Principles

1. **Trace backwards.** A claim links to its checks, a check links to its receipt, a receipt shows
   the quote highlighted in its raw output. The pipeline draws the ledger connected to the stages
   that write, cite and check it.
2. **One signal.** Lime means verified, live or primary. It never decorates a heading or a border.
3. **State, not ornament.** Colour, icon and words carry state together, never colour alone. Motion
   only reports a change of state.
4. **Show the real thing.** Every figure comes from a run event or the report. Nothing is estimated,
   nothing is invented, controls that cannot act are not drawn.
5. **Quiet until it matters.** Zero counts are muted; exceptions (retries, rejections, blocks) step
   forward in amber or red.

## Colour

All colour goes through tokens at `:root`. Values were checked for contrast in the browser.

| Token | Value | Use |
| --- | --- | --- |
| `--bg` | `#0b0f12` | Workspace ground |
| `--bg-2` | `#10161a` | Side columns, wells, inputs |
| `--bg-3` | `#151c21` | Raised: hover rows, selected rows, menus |
| `--rule` | `#242d34` | Hairline dividers |
| `--rule-2` | `#35414a` | Strong rules, control outlines, corner ticks |
| `--field` | `#5d6b76` | Input edges (3:1 against `--bg-2`) |
| `--ink` | `#e8edf0` | Primary text |
| `--ink-2` | `#a1adb7` | Secondary text |
| `--muted` | `#7d8b96` | Supporting text (4.9:1 on `--bg`) |
| `--signal` | `#c6f46d` | Verified, live, primary action, selection |
| `--signal-ink` | `#16200a` | Text on lime |
| `--warn` | `#d9ab61` | Handled problems: retries, repairs, unsupported claims, approvals waiting |
| `--bad` | `#e87979` | Rejected claims, blocked actions, failures, quarantined input |
| `--info` | `#8caec8` | Simulation mode, neutral system notes |

Tints are derived with `color-mix` from these tokens, never written as new colours.

## Type

- **Geologica** (variable, OFL) for everything a person reads: headings, prose, labels, figures.
  Headings use weight 300 to 400 with the sharpened corners (`"SHRP" 100`); body text 350 to 400
  at 13 to 14px. Labels are the body face a step smaller, sentence case, never tracked capitals.
- **JetBrains Mono** (variable, OFL) only for machine values: receipt ids, run ids, hashes, tool
  names in payloads, logs, raw JSON and config diffs.
- Figures use `font-variant-numeric: tabular-nums`; a unit follows a figure a step smaller in
  `--muted`.

| Step | Size | Use |
| --- | --- | --- |
| Display | 28px / 300 | Idle workspace statement, conclusion claim on wide screens |
| Section | 18px / 400 | Inspector section heads |
| Panel | 14px / 450 | Panel titles, stage names |
| Body | 13.5px / 380 | Application text |
| Meta | 12px / 400 | Metadata, labels |
| Code | 12px | Logs, payloads, hashes |

## Geometry

- 4px spacing scale: 4, 8, 12, 16, 20, 24, 32, 40.
- Radius 4px for controls and wells, 6px for menus and drawers, 999px only for the primary run
  action and compact state markers.
- Columns are separated by hairlines, not gaps or cards. No card sits inside another.
- Corner ticks (Vantage) frame the one measured object on a screen: the execution pipeline.
- No decorative shadows. The drawer uses a solid edge; elevation is a lighter surface.

## Layout

Desktop first, a single workspace at 100vh from 1280px up:

```
toolbar      wordmark | incident context | run status          mode | approvals | runs | source
navigator    incident list, brief, failure injection, live model, pacing, run action (sticky)
workspace    pipeline instrument, telemetry, trace | timeline with filters
inspector    Conclusion | Actions | Evidence tabs
```

- 1536 and up: navigator 300px, inspector 440px.
- 1280 to 1535: navigator 280px, inspector 400px.
- 900 to 1279: navigator and workspace side by side; the inspector moves under the workspace and the
  page scrolls.
- Under 900: one column in reading order (navigator, workspace, inspector). The pipeline keeps its
  geometry and scrolls sideways inside its own frame.

## Components

- **Mark.** A ruled ledger: a spine with three entries, the last one lime. It stands for recorded
  evidence with one verified line.
- **Toolbar.** 48px. Identity on the left, the current incident and run status in the middle,
  actions on the right. Simulation reads "Simulation" with a flask icon in `--info`; live mode reads
  "Live model" with the model name and a lime dot. They never look alike.
- **Navigator rows.** Incidents are rows with a title and a mono id; the selected row gets a 2px
  lime spine and the raised surface. Failure injection is a ruled list of switches.
- **Pipeline instrument.** Custom SVG sized to its container at 1:1 so text never scales. Seven
  stages on one trace line; markers show pending (hollow), active (lime with a slow ring), done
  (ink check), warned (amber, with the retry count) and failed (red cross). The verifier to analyst
  revision loop and the analyst to investigator follow-up loop are real edges. The receipt ledger is
  a rail under the stages with one tick per receipt, connected to the stages that write (investigator),
  cite (analyst, reporter) and check (verifier) it; a tick turns lime when a verified claim cites it
  and red when a rejected claim does. Stages are keyboard focusable; selecting one filters the trace
  and shows its measured details.
- **Telemetry.** Four primary measures (tool calls of budget, receipts, verified claims, rejected
  claims) in figures, then the exceptions as a compact inline list that is muted at zero.
- **Trace.** Rows with time, agent (shown when it changes), an event icon, and the sentence in
  Geologica. Payloads open inline in mono with a copy action. Filters for agent, event kind and text;
  expand and collapse all; Follow keeps the newest row in view and pauses when you scroll up.
- **Timeline.** A waterfall on the server clock with gridlines, agent rows and nested tool rows.
- **Inspector.** Conclusion (claim, verification checks, supporting receipts, other findings,
  rejected claims, report and downloads), Actions (policy decision and reason per action, approval
  controls, audit chain), Evidence (tool budget meter and the receipt ledger). A receipt opens inline
  with its tool, arguments, time, hash id, the claims that cite it and its raw output with the cited
  quote highlighted.
- **Recent runs.** A drawer laid out as a run log table.
- **Notices.** Only for effects the page cannot show (a citation of a missing receipt, a refused
  clipboard). Successful actions are confirmed in place.

## Motion

120ms for hover and press, 200ms for panels and rows, 240ms for the drawer, `cubic-bezier(0.2, 0.8,
0.2, 1)` out. The only loops are the active stage ring and the run status loader, and both stop when
nothing is running. `prefers-reduced-motion` removes all of it; every state stays readable still.

## What is deliberately absent

- Execution of remediation. Ledgerline proposes, gates and records approvals; it does not run
  actions, so there is no "executed" or "failed execution" state to show.
- Confidence percentages. The evidence score is a capped heuristic (0.25 per corroborating tool plus
  0.1 per checked quote) and is labelled with its formula.
- A marketing page. The idle workspace states what the product does in one line and the run action
  is the call to action.

## Credits

Material: Hallmark's Vantage theme (MIT). Fonts: Geologica and JetBrains Mono, both SIL Open Font
License, self-hosted through Fontsource. Icons: Lucide (ISC). Pattern references, recreated from
scratch: Bencho (segmented meter, nine-pixel loader, notice stack), transitions.dev, libraries.dev,
Kobra, Evil Charts, affectUI, BoardUI.

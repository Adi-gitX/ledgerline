# Ledgerline design system

Ledgerline is an instrument for engineers who want evidence before they act. The interface is built
around one idea, the chain of custody: every conclusion on screen can be followed back through the
verifier's checks to the exact receipt and quote it rests on. Anything that has not passed
verification is never styled as fact.

The look is a light operations console: a white sidebar, framed figure cards, black primary
actions and green for whatever is live or verified. Its visual language follows a reference video
the owner supplied (an agent automation dashboard concept), used as inspiration only: no
layout, artwork, copy or code was taken from it, and none of its product names or logos appear. The
dark theme from the previous design stays available under Appearance.

This file is the contract. `web/src/styles.css` implements it, and its first lines carry the
Hallmark stamp.

## Principles

1. **Trace backwards.** A claim links to its checks, a check links to its receipt, a receipt shows
   the quote highlighted in its raw output.
2. **Real figures only.** Every number, bar, node and card is read from a stored run or the run on
   screen. There are no week-over-week deltas, because the server keeps runs for a day, and no
   welcome copy or invented totals.
3. **One signal.** Green means live or verified. Black is for the primary action. Amber and red are
   kept for exceptions: retries, unsupported claims, rejections and blocks.
4. **State, not ornament.** Colour, icon and words carry state together, never colour alone. Motion
   reports a change of state or draws data in; it never loops for decoration.
5. **No dead controls.** Every button, tile, bar and node does something. Controls that cannot act
   are not drawn.

## Colour

Light (default):

| Token | Value | Use |
| --- | --- | --- |
| `--page` | `#f7f7f8` | Page ground |
| `--panel` | `#ffffff` | Cards, sidebar, dialog |
| `--frame` | `#f1f1f3` | The outer frame around figure cards and the chart row |
| `--ink` / `--ink-2` / `--muted` | `#111113` / `#3f3f46` / `#66666f` | Text, 4.9:1 or better on every surface |
| `--primary` | `#111113` | Primary buttons, the focused bar |
| `--signal` | `#166534` | Verified text, approved decisions |
| `--live` | `#16a34a` | Live dots and flow beads |
| `--warn` / `--bad` | `#92400e` / `#b91c1c` | Exceptions |
| `--teal` / `--purple` | `#0891b2` / `#7c3aed` | Retries and claims not verified, in the chart only |
| `--field` | `#8a8a94` | Field and control borders, 3:1 or better |

Dark keeps the previous steel palette (`#0b0f12` ground, `#c6f46d` signal) with the same token
names, so every component works in both. The theme is stored in this browser only; System follows
the operating system.

## Type

Inter (variable) for everything a person reads, JetBrains Mono for machine values: receipt ids,
hashes, tool names, run ids and payloads. Both are SIL Open Font License, self-hosted through
Fontsource. Sizes: 26 page title, 28 figure, 17 section, 15 panel, 13.5 body, 12.5 meta, 11.5 small.
Figures use tabular numbers. Labels are sentence case.

## Geometry

Radii 6, 8, 12 and 16 px; figure cards nest a 12 px white card inside a 16 px grey frame. Spacing
runs on a 4 px scale (4, 8, 12, 16, 20, 24, 32, 40). Controls are 32 to 36 px tall. Shadows are two
soft layers and only lift cards, tiles and popovers.

## Layout

- **Sidebar** (264 px): Workspace (Overview, Investigation, Approvals with its waiting count, Run
  history), Setup (Settings, Appearance, Source), the five newest runs, and a card showing the open
  run's tool calls against its budget. It collapses to an icon rail by hand, by default below
  1024 px, and becomes a bottom tab bar on phones.
- **Top bar:** breadcrumb, search across bundled incidents and stored runs (Cmd or Ctrl K), New
  investigation, and a bell that shows when actions wait for approval.
- **Overview:** four figure cards, then one framed row holding the evidence-per-run chart and the
  tool hub, then the seven agents as a horizontal row of cards.
- **Investigation:** the pipeline, the run telemetry and the trace in the main column; the
  inspector (Conclusion, Actions, Evidence) is sticky on the right and drops below at 1279 px.
- **Run history** and **Settings** are plain pages of cards. Settings pairs the model card with Appearance and a Privacy card that states whether this deployment runs analytics. Below 768 px each run in the history becomes a stacked card instead of a table row.
- **Docs** has a sticky contents list beside a column of section cards; below 1024 px the list turns into a row of scrollable chips. Code blocks carry a copy button and wrap on phones.
- Breakpoints: 1536, 1440, 1280, 1024, 900 and 600 px. Tested at 1920, 1536, 1440, 1280, 1024, 768
  and 390.

## Components

- **Figure card.** Icon, label, figure that counts up (CountUp.js) when it changes, unit, then a
  footer line with what the figure means and an info tooltip with its exact rule.
- **Evidence per run.** Apache ECharts stacked bars per stored run: receipts, retries and claims not
  verified, over a pale column for the tool budget. Bars are grey until focused; the focused run is
  drawn in black, teal and purple with a tooltip. Hover, click, arrow keys and Enter all work, and
  the chart carries an ECharts aria description of every bar. Range: 7, 14 or 30 runs.
- **Tool hub.** The investigator in the middle, its six tools around it as buttons that open that
  tool's receipts. Edges are ECharts flow lines; green beads travel out along tools that were
  called, amber along tools that failed or retried, and idle tools get a dashed line.
- **Agent card.** Status pill, last note, description, events, time on the clock, retries, and two
  actions: Timeline and View trace, both filtered to that agent.
- **New investigation dialog.** Incident chips, a paste-your-own tab, failure tiles with a live
  description of what each will cause, readable pacing, and Start. Focus is trapped while open and
  returns where it came from.
- **Pipeline, trace, inspector, receipts, actions and audit chain** keep the behaviour of the
  previous design: real trace filters, a two-step approval that never bypasses the guardian, blocked
  actions without an approve control, and receipts with the cited quote highlighted.
- **Claims not verified.** Labelled "Claimed:", rejected text struck through in red, unsupported
  reasons on an amber rule. The run telemetry and the overview call the total "Not verified" and
  split it into rejected and unsupported.
- **Evidence weight.** Shown under Verification as the verifier's score with the sum that produced
  it (0.25 per tool plus 0.1 per checked quote, capped at 1). It counts evidence; it is not a
  probability.
- **Notices.** A toast when a run finishes (verified, with a link to the conclusion or the waiting
  actions, or inconclusive), and for effects the page cannot show in place.

## Motion

120 ms for hover and press, 180 ms for panels, 240 ms for the dialog and notices, `cubic-bezier(0.23,
1, 0.32, 1)`. Data is the one exception: chart bars grow in over 520 ms with a short stagger and
figures count over 600 ms, because the point is to see the numbers arrive; updates after that take
220 ms. The only loops are the live dots, the pulse on the hub while a run is in progress, and the
flow beads, and the beads stop whenever the overview is off screen. `prefers-reduced-motion` turns
off chart animation, flow beads, counting and every loop; every state stays readable still.

## What is deliberately absent

- Execution of remediation. Ledgerline proposes, gates and records approvals; it does not run
  actions.
- Confidence percentages and week-over-week growth figures.
- Third-party product logos. The hub shows Ledgerline's own six tools.

## Credits

Visual inspiration: a dashboard concept video supplied by the owner. Charts: Apache
ECharts (Apache-2.0). Counting figures: CountUp.js (MIT). Fonts: Inter and JetBrains Mono (SIL Open
Font License) through Fontsource. Icons: Lucide (ISC). Process: Hallmark (MIT).

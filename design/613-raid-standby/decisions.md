# Design decisions: raid sign-ups with Stand-by, core members and roster lock-in

- Design issue: #613; covered build issues: #620, #621
- Revision: 1; replaces: none (builds on merged `design/559-raid-signups/`)
- Maker: anthropic/claude-opus-5-5 (via claude-bridge), thinking medium; four sessions
  (design-613 and three successors after context handoffs)

## Choice and approval
**Chosen: the combined version** (`index.html`, built from Robert's picks below; it adds no
behaviour that a or b lacked, so no further critique was needed). Robert, 2026-12-01, after
seeing the picker and over-warning changes and my recommendations for B, C and E: "I'm happy
with it. Make your recommendations for the rest and get it built." Only his "merge" on the
design PR approves it for building.

| # | Decision | Options (version) | Robert's pick and why |
| --- | --- | --- | --- |
| A | Free slots in a role | a: dashed "N open slots" row ending the role list; b: "· N open" in the role heading | **b**, Robert 2026-11-30: "Just pick whatever you recommend for 4" (recommended: same fact, less clutter on phone). Applied to both versions; a's dashed row is gone. |
| B | Where Stand-by sits | a: sidebar card where Bench was, grouped by role; b: sub-list under each role in the roster | **a**, on Robert's delegation 2026-12-01 ("Make your recommendations for the rest"): keeps the roster short and scannable; b lengthens long rosters, worst on phone. |
| C | "Your place" line | a: sentence only (calendar: line under the buttons); b: status pill + sentence (calendar: pill beside the name) | **b**, on Robert's delegation 2026-12-01: the pill scans faster, above all down the calendar list; the raid page keeps the full sentence. |
| D | Core members picker | a: search + picked list grouped by role with Remove; b: role-grouped checklist with a filter | **Neither**, Robert 2026-11-30: "I don't love either version of the core member selectors." Replaced in both versions by his design: a button per role opens that role's checklist window (Raider, Trial, Officer ranks). Lost: a's type-to-search suggestions and b's single long checklist; Robert asked for the replacement himself. |
| E | Series scope choice | a: radio group under Core members; b: two save buttons | **a**, on Robert's delegation 2026-12-01: choose, then one Save; avoids two save buttons side by side. |

## Alternatives
All three versions (a, b, combined) are captured for every state at 390 and 1440 in
`screenshots/all/` (246 images, manifest included) before `versions/` was removed.
- **Version a** — only it had (now dropped): the dashed "N open slots" row (A), the sentence-only
  "your place" with the calendar sentence line (C), and the search-and-suggest core picker
  (D, already replaced). Images: `screenshots/all/a-*`.
- **Version b** — only it had (now dropped): the per-role Stand-by sub-list in the roster (B), the
  two save buttons for a series raid (E), and the single long checklist picker (D, already
  replaced). Images: `screenshots/all/b-*`.
- Confirmation: Robert was shown each option's difference in numbered questions 4 and 8–10,
  then answered "Just pick whatever you recommend for 4" and "Make your recommendations for
  the rest and get it built" (2026-11-30 and 2026-12-01). Both earlier pickers were dropped
  at his request ("I don't love either version of the core member selectors").

## Independent critique
- Maker: anthropic/claude-opus-5-5 (claude-bridge). Checker routed by
  `node /git/maestro/routing/route.ts role checker --maker claude-bridge/claude-opus-5-5`:
  GPT-5.6 Terra (openai), thinking medium (the run's own report names itself "GPT-5.2").
- Command (2026-11-29): `node /git/maestro/scripts/read-only-run.ts "$PWD" review
  /git/maestro/skills/design-feature/reviewer-prompt.md "Design: <folder>. Images and
  manifest: /tmp/design-review-WECQEW/versions. …" -- --model openai/gpt-5.6-terra
  --thinking medium`; exit 0, workspace unchanged. Output:
  `/tmp/design-review-WECQEW/critique1.txt`.
- Verdict 1: **FIXES**, one item. Checklist 1–4 and 6 pass; all 160 images (40 states × 2
  versions × 2 widths) inspected and OK.
  1. Core picker alternatives were not locally interactive (search suggestions inert, b's
     checkboxes had no handler), so Robert couldn't try decision D. **Fixed:** both pickers
     now add/remove/filter locally, update "N picked", role counts and the over warning,
     enforce one character per member (siblings disabled with the reason), show the
     Tentative inline confirm on removal in Edit raid (Keep restores, Remove removes), add
     the stand-by note for an Accepted stand-by member, show the series scope choice after
     the first change in Edit raid, and keep focus on the search/filter or the toggled
     checkbox. Proved offline in Chrome (network Offline, only file/data: requests) by
     scripted input/click runs on a and b in edit-core-notes, schedule-new and series-form;
     images `/tmp/design-review-WECQEW/picker-proof/{a-search-390,b-confirm-390}.png`.
     Refreshed captures: `/tmp/design-review-WECQEW/versions2` (160 images).
- Re-check of fix 1 only (2026-11-29, same checker and command, prompt limited to fix 1 with
  evidence versions2, picker-proof and /tmp/design-review-J93ukj/offline): **PASS**, exit 0,
  workspace unchanged. Output: `/tmp/design-review-WECQEW/recheck1.txt`.
- **Critique 2** (2026-11-30, after Robert's picker redesign and over-warning change; new
  behaviour, so a full critique): same checker GPT-5.6 Terra, `--model openai/gpt-5.6-terra
  --thinking medium`, same read-only-run command with evidence
  `/tmp/design-review-WECQEW/versions3` (164 images, 41 states × 2 versions × 2 widths) and
  `/tmp/design-review-WECQEW/picker-proof2`; exit 0, workspace unchanged. Output:
  `/tmp/design-review-WECQEW/critique2.txt`. Verdict **PASS**, no fixes; all 164 images
  inspected. Trade-offs noted for B, C and E (below).
- Reviewer's noted trade-offs (for Robert, not fixes): a's sidebar Stand-by card is compact
  but a separate cross-reference; b's per-role sub-list co-locates but lengthens long
  rosters; b's checklist picker is very long on phone (series form 5,280px), so its filter
  is essential; a's calendar sentence makes rows taller, b's pill is more scannable but
  drops the sentence on the calendar.

## Comments and changes
| ID / source | Version / element | Original note | Agreed change and verification | Resolved |
| --- | --- | --- | --- | --- |
| herdr 2026-11-30 (Robert) | a and b / officer-over, "over by N" | "The 'over by 1' doesn't seem prominent enough. It just looks like a little note." | Q7 answered "Whatever you think is fine": warn StatusPill "Over by N" in the role heading, warn-wash box under it ("13 Healers hold 12 slots, so Healers are over by 1. Move someone to stand-by, or add a Healer slot in Edit raid."), warn summary pill and meter, same pill and box on the picker (officers only). Built; checked in officer-over and schedule-core-warnings at 390/1440 (`/tmp/design-review-WECQEW/versions3`). | Yes (herdr; no Open Design ID) |
| herdr 2026-11-30 (Robert) | a and b / core members picker (decision D) | "I don't love either version… there should be a button for tank, healer, and DPS so that you can then click into a separate menu for each… I like the idea of a full list of healers that we can then just check (only Raider ranks should show up here)." | Agreed: one picker for both versions (role buttons → per-role checklist window); Q5: Raider, Trial and Officer ranks ("a Trial also has a Raider rank"), no Socials. Q6 "This looks good": three role buttons with "N of M picked", each opens a window (full screen on phone) with a filterable checklist and Done; picked names listed under each button; one per member across roles. Decision D replaced. Built: new state schedule-role; edit-remove-tentative and schedule-core-warnings open the Healers window. Offline scripted proof on a and b (filter, tick, over warning, one-per-member, Tentative Keep, Done/Esc return focus, scope choice appears): `/tmp/design-review-WECQEW/picker-proof2` (only file:/data: requests). | Yes (herdr; no Open Design ID) |

### Maker's own inspection before critique (2026-11-29)
Captures inspected from `/tmp/design-review-J93ukj/v1`–`v8` (160 images each). Fixed in the
renderer, then regenerated:
1. member-none-left showed 39 of 40 (DPS 24/25), so "no slots left" was untrue: fixture
   now fills all 40 and the line shows.
2. Phone manage rows: "Move to stand-by" landed beside a wrapped date on some rows; it now
   always takes its own line on phone (`basis-full md:basis-auto`).
3. officer-move-nobody still listed a DPS stand-by (gavel): fixture now has nobody waiting.
   "Next in line" now marks the first raider Accept (the one who would move in), not simply
   place 1; with only Tentatives/socials waiting, no tag shows.
4. Form-state captures showed only the top of the dialog: each form state now scrolls its
   subject (notes, Tentative confirm, lock-in error, scope choice, refusal, picker
   warnings) into view, also after a resize.
5. Officer stand-by numbers showed raw order values (1, 13): they now show place within the
   role (1, 2, …), in the list and the Move Modal.
6. After lock-in and Sign-ups closed: Accepted stand-by stayed out while slots were open,
   contradicting #609 decision 19; lock-in now fills each freed slot from the first raider
   Accept of that role.

## Revision 2026-12-02: answer dropdown stays on stand-by rows
Robert chose to keep the answer dropdown and correct this record (BF43, option 1):
https://github.com/robpaolella/bureaucracy-forever/issues/609#issuecomment-7351104999

With **Manage sign-ups** on, each stand-by row shows **Move to roster** (secondary button)
and, on its own line below, the answer dropdown: a select labelled "Answer for them: <name>"
with the options No answer yet, Accepted, Tentative and Absent, as built in
`components/raid/StandbyCard.tsx` (`AnswerFor`). It is the same `AnswerFor` dropdown, with
the same wording, as the roster rows. This matches the phone hint "Shows answer
controls and moves on each row and on stand-by." Where the pictures in `index.html` and
`screenshots/` show only Move to roster, this decision wins. The pictures are not redrawn.

## Experiment
None.

## Open items
None affecting the approved scope. Offline proof of `index.html` (2026-12-01, network Offline,
only file:/data: requests; picker script run, state switcher, fonts loaded):
`/tmp/design-review-WECQEW/final-offline`. Host snapshots (`hosts/`) were removed at freeze;
their capture commands and the parts used stay recorded in `brief.md`.

## Build handoff
Merged folder/revision is the feature authority; DESIGN.md/live site govern site-wide
look. Reconcile issues and paused branches in prep before marking ready. Without a
conductor, the design session owns that follow-up. Later revisions use new issues/PRs.

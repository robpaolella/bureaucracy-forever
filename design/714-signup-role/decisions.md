# Design decisions: choose the role a sign-up brings

- Design issue: #714; covered build issues: #719 (member's Bringing menu, row naming), #720
  (officers' control)
- Revision: 1; replaces: none
- Maker: claude-bridge/claude-opus-5-5 (design-714 sessions, 2026-12-06)

## Choice and approval
**Chosen: version a**, now `index.html`. Robert, 2026-12-07: "I like version A." Picks per
decision below (his questions 6–12); nothing needed combining. Approval, 2026-12-08, his
exact words after seeing the tidier stand-by rows and question 12: "This all looks good.
Build it." Why a: the role reads in the row's own line without an extra tag, and three
role buttons are visible and one tap, matching Accept / Tentative / Absent.

| # | Decision | Options (version) | Robert's pick and why |
| --- | --- | --- | --- |
| A | How a row names a chosen role | a: the role replaces the spec in the row's line ("Quill Case · Druid · **Healer**", screen readers also hear "chosen for this raid; usually DPS"); b: spec kept, a neutral "Playing Healer" tag beside the name | **a** ("6. I like A.") |
| B | The officers' control on a row | first versions: a: a compact select under the name; b: a "Change" button and window | Settled by Robert's feedback (2026-12-06, "all these drop-down boxes on the officer side are offset to one another. It's getting messy"): no menus on rows; both revised versions use an aligned Change button and a window |
| C | How the role is chosen, once each character is one line | a: Tank / Healer / DPS buttons; b: a second menu | **a** ("7. I like A.") |
| D | Switching character when a role is already chosen | Session proposal: keep the role if the new character can play it, else its own role | Replaced by Robert: "8. Priority 1 when switching to a new character should be the primary role of that character first." Built: the new character's own role. Member's head only, a second priority (his question 12, 2026-12-07): keep the held role when the own role is full and would cost the slot and the new character can play the held role. Confirmed 2026-12-08 ("This all looks good. Build it.") |
| — | Officers' Change button and window | Both versions | Approved ("9. Yes, I like it.") |
| — | The two new warning sentences (brief.md Boundaries) | Both versions | Approved ("10. Yes, approved.") |

Approval for building: Robert's "Build it" (2026-12-08). In this repo (one of Robert's own,
git-workflow.md, Robert's own repos) agents merge the design PR once its checks and review
pass; the design PR's link is posted on #714 as `## Design PR`.

## Alternatives
| Version | What differs | Only this version has | Robert's OK to drop | Evidence |
| --- | --- | --- | --- | --- |
| a (first) | One combined character-and-role menu; officers' select on rows | The combined list; the officers' in-row select | Robert rejected both (feedback 2026-12-06, quoted in Comments); confirmed 2026-12-07 ("11. Confirmed.") | [screenshots/first-versions](screenshots/first-versions/) (a-*) |
| b (first) | Combined menu; officers' window with role pills grouped by character | The grouped role pills in the window | Rejected with the combined list (same feedback); confirmed 2026-12-07 ("11. Confirmed.") | [screenshots/first-versions](screenshots/first-versions/) (b-*) |
| a (revised) | Role buttons; role in the row's line; tidier stand-by rows | — | Chosen (now `index.html`) | [screenshots/all](screenshots/all/) (a-*), [screenshots/approved](screenshots/approved/) |
| b (revised) | Role menu; "Playing Healer" tag | The second role menu; the "Playing" tag (b also got the tidier stand-by rows, kept in a) | Robert picked a's option on both, by name, in questions 6 and 7 (2026-12-07: "6. I like A. 7. I like A."), then "This all looks good. Build it." (2026-12-08). Lost: the role as a menu and the tag | [screenshots/all](screenshots/all/) (b-*) |

Trade-offs (from the critique, not a choice): a is the fastest to change but makes every
eligible officer row taller, especially on phones; b keeps rows scannable and shows the
consequence before saving, at the cost of an extra step.

## Independent critique
- Maker claude-bridge/claude-opus-5-5; checker routed by `node /git/maestro/routing/route.ts
  role checker --maker claude-bridge/claude-opus-5-5` → OpenAI GPT-5.6 Terra, thinking medium.
- Command: `node /git/maestro/scripts/read-only-run.ts "$PWD" review
  /git/maestro/skills/design-feature/reviewer-prompt.md "Design: … Images and manifest:
  /tmp/design-review-FCfWHl/versions …" -- --model openai/gpt-5.6-terra --thinking medium`.
- Run 1 (2026-12-06): verdict PASS, but the launcher exited 3 (CHANGED): a worktree
  `/tmp/716-main-check` disappeared during the run. That worktree belonged to the #716
  worker running at the same time (its session created and removed it for a main check);
  the reviewer changed nothing. Run discarded and repeated.
- Run 2 (2026-12-06, exit 0, workspace unchanged): **FIXES**, 2 items, all 80 images
  inspected and passed:
  1. decisions.md was still the template → filled with the pre-choice record (this file).
  2. brief.md didn't say whether an empty roster applies → added to "Not applicable".
- Fixes-only re-check (2026-12-06, exit 0, unchanged): **PASS** on both items. Final verdict
  for the first versions: PASS.
- Revised versions (after Robert's feedback), run 4 (2026-12-06, exit 0, unchanged): **FIXES**,
  all 80 images readable:
  1. Warning copy didn't match SYNC-SPEC's "Warning texts" → the full-role sentence now
     follows the contract word for word ("are full"; " as <Role>" only when the role isn't
     the character's own), and the two new sentences are recorded in brief.md for #715.
  2. Open items named A and B → now A, C and D.
- Fixes-only re-check, run 5 (2026-12-06, exit 0, unchanged): **PASS** on both. Final verdict
  for the revised versions: PASS. Outputs `/tmp/design-review-FCfWHl/critique-{4,5}.txt`.
- Output kept in `/tmp/design-review-FCfWHl/critique-{1,2,3}.txt` (not in git).
- After Robert's picks, run 6 (2026-12-07, exit 0, unchanged; same checker and command, evidence
  `/tmp/design-review-FCfWHl/v3`, all 80 images inspected): **FIXES**, 1 item: the member-head
  second priority for decision D is Robert's to confirm, and needs a targeted proof once he
  answers. The consolidated stand-by rows passed ("materially better … a valid
  accessibility-preserving trade-off over undersized controls"). Offline check of that edge
  case (2026-12-07, session `d714-offline`, network Offline): in member-menu, Red Tape (Tank
  slot, DPS full) picking Quill Case landed on Tank with no window; picking Ink Tray (Healer,
  full, can't tank) opened "Give up your slot?"; in officer-choosing, picking Docket Seal set
  Healer, its own role. Output `/tmp/design-review-FCfWHl/critique-6.txt`.
- Fixes-only re-check, run 7 (2026-12-08, exit 0, unchanged, on the frozen folder and
  `/tmp/design-review-FCfWHl/approved`): **PASS** — Robert confirmed the second priority, the
  offline proof covers both outcomes, and the 40 approved images are byte-identical to the
  passed a-* images. Final verdict: PASS. Output `/tmp/design-review-FCfWHl/critique-7.txt`.

## Comments and changes
| ID / source | Version / element | Original note | Agreed change and verification | Resolved |
| --- | --- | --- | --- | --- |
| herdr 2026-12-06 | Both versions: Bringing menu, officers' rows | "The drop-down double or triple-listing a single character to represent multiple roles is not good at all. It needs to just be a single line for each character and the role selection should be handled another way. And all these drop-down boxes on the officer side are offset to one another. It's getting messy. This role selection needs to be truncated somehow, not create a major list for people." | Bringing is one line per character; Role is a separate control showing only that character's roles (a: buttons, b: menu); officers get an aligned Change button before Move to stand-by and a window (one line per character, then Role). Rendered at both widths for all states and checked offline | Done; Robert picked a (2026-12-07) |
| herdr 2026-12-07 | Version a: Stand-by card, Manage on | "The only thing I don't like is how ugly the Stand-by list is starting to look. Each row is so poorly defined with buttons all over the place. Let's find a way to clean that up. Smaller buttons maybe, consolidating buttons, etc. You decide what could look best there." | Buttons can't get shorter (44px floor, `Button.tsx`), so the row is consolidated instead: the answer shows once (in its select; the separate answer line hides with Manage on); every action sits in one full-width line under the name in the roster's order, Answer for them · Change · Move to roster, with an invisible Change kept on rows without one so Move to roster always lines up at the right; 12px more room per row. Rendered at 390 and 1440 (officer-manage, officer-standby, officer-max) | Done; Robert, 2026-12-08: "This all looks good." |

## Experiment
None.

## Open items
None affecting the approved scope.
- Contract follow-up for the builds (#719, #720): SYNC-SPEC §8 "Warning texts" on
  `package/713-signup-role` (#723, merged while this design was open) words three 713
  sentences differently from the ones Robert approved here (Q10, 2026-12-07): the same
  character into a full role ("Switching to DPS gives up …" there; "Bringing Red Tape as DPS
  gives up …" here), another character in a chosen role ("as a Tank" there; "as Tank"
  here), and the core one (brief.md Boundaries). SYNC-SPEC itself says the build that adopts
  a differently worded design changes it there and in the bot's copy; the approved design
  wins on wording (AGENTS.md, Designs). SYNC-SPEC's Discord Bringing menu ("<character> ·
  <Class> · <Role>" options, #723) is the bot's own control and outside this design; the
  raid page does not use that format (Robert's feedback, 2026-12-06).

## Revision 2026-12-08: warning wording follows SYNC-SPEC
Robert, 2026-12-08, asked which wording the three new 713 warnings use (his question 13:
SYNC-SPEC §8 "Warning texts", merged in #723, or the design's from his question 10), with
the session recommending SYNC-SPEC's: "Just take your recommendation and go." (#730)

The server's go-ahead text, shown in the give-up window, is SYNC-SPEC §8's, word for word.
Where `index.html` and the screenshots show the design's sentences (warn-role-full,
warn-core, officer-own-warn), this revision wins; the pictures are not redrawn.
- Same character, full role: "DPS are full. Switching to DPS gives up your Tank slot, and
  you'll go on stand-by for DPS." (replaces "… Bringing Red Tape as DPS gives up …").
- Another character in a chosen role that is full: "Tanks are full. Bringing Rubber Stamp
  as a Tank gives up your Healer slot, and you'll go on stand-by for Tanks." ("as a Tank",
  "as a Healer", "as DPS"; replaces "as Tank"). On its own role the existing sentence
  ("Healers are full. Bringing Paper Trail gives up …") stays.
- Core member, same character, full role: "Switching to DPS gives up your core slot with
  Red Tape. DPS are full, so you'll go on stand-by for DPS, and the core slot won't come
  back if you change your mind." Switching away from the core character keeps SYNC-SPEC's
  existing sentence ("Bringing Paper Trail gives up your core slot with Red Tape. Paper
  Trail signs up like anyone else, …"), whatever role is chosen.

This closes the "Contract follow-up for the builds" in Open items: SYNC-SPEC and the bot
keep their wording; nothing else in the design changes.

## Build handoff
Merged folder/revision is the feature authority; DESIGN.md/live site govern site-wide
look. Reconcile issues and paused branches in prep before marking ready. Later revisions
use new issues/PRs.

## Equal loot reserves (2026-12-22)

Robert approved the equal-reserves plan for issue #888. A character-switch notice says “Removed reserve on {item}: {reason}” without identifying the old slot as hard or soft.

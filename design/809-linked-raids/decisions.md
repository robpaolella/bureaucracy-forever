# Design decisions: linked raid nights

- Design issue: https://github.com/robpaolella/bureaucracy-forever/issues/809; covered build issues: 815, 816, 817, 818
- Revision: 1; replaces: none
- Maker: anthropic/claude-opus-5-5

## Interview answers (Robert, this tab, 2026-12-14)
1. Month view stays as is: each night its own entry. ("Yes.")
2. Accept both nights disappears once both are accepted; with one accepted it stays and accepts the other. ("Okay.")
3. Answer for them on a linked night: the pick opens a small window (Both nights picked / This night only), then saves. ("Yes.")
4. Raid week: lockouts reset Tuesday 7:00 AM guild time; a follow-up night must be in the same raid week. The reset follows daylight saving: "It's always going to be 7:00 AM but of course 7:00 AM technically moves based on DST, but it will still always be 7."

## Choice and approval
Chosen: **version b, "pair as one"**, unchanged except the Edit raid wording Robert asked for
(Comments below) and one layout fix (below). Robert picked b on every decision that split
the versions:

| # | Decision | Options (version) | Robert's pick and why |
| --- | --- | --- | --- |
| 5 | Calendar list: how the pair shows | a: two rows, each with "Night 1 of 2 · Next night: …"; b: one card "Onyxia's Lair · 2 nights" with both nights and one Accept both nights | **b** ("I like version B for all of it", this tab, 2026-12-14). I had recommended a. |
| 6 | Raid page: reaching the other night | a: "Night 1 of 2 · Next night: …" link line; b: two date buttons above the title, current night marked | **b** (same message). I had recommended a. |
| 7 | Raid page: Accept both nights placement | a: own line under Accept / Tentative / Absent; b: beside them | **b** (same message). I had recommended a. |
| 8 | Edit raid: Both nights / This night only | a: appears after a shared field changes, after the core picker; b: always at the top | **b** (same message), as recommended. |

Robert's confirmation, this tab, 2026-12-14: "9. Drop A. 10. Approved." In his own repo,
"approved" is also the go-ahead to merge the design PR once ship's checks and review pass.
The Design PR link goes on the design issue (`## Design PR`).

Layout fix after approval, no design change: at 390 the follow-up night's Date and Start
fields in Schedule a raid were too narrow and cut off the date ("12/15/202"). They now stack
on phones and sit side by side from 640px (`grid-cols-1 sm:grid-cols-2`). Checked
schedule-pair, schedule-early and schedule-week at 390 and 1440 before the final captures.

## Alternatives
| Version | What differs / why rejected or chosen | Only this version had (lost) | Robert's OK to drop | Evidence |
| --- | --- | --- | --- | --- |
| a "linked rows" | Left out: Robert chose b on decisions 5–8 | Each night as its own calendar row with "Night 1 of 2 · Next night: …"; the same link line on the raid page instead of the date buttons; Accept both nights on its own line under the answer buttons; Edit raid's choice appearing only after a shared field changes | "9. Drop A.", this tab, 2026-12-14 | [All-version manifest](screenshots/all/manifest.json), `a-*.png` |
| b "pair as one" | Chosen; became `index.html` | — | — | `b-*.png` in screenshots/all; [approved manifest](screenshots/approved/manifest.json) |

A version is removed, replaced or left out at freeze only after Robert confirms what it
alone had can go.

All-version captures (152: 2 versions × 38 states × default × 390/1440) were taken after
the layout fix, every one inspected, the manifest checked complete, then copied to
`screenshots/all/` before `versions/` was removed. Approved captures (76: 38 states ×
default × 390/1440) are in `screenshots/approved/`; all 76 are byte-identical to the
inspected `b-*` images. Offline proof of `index.html`: fresh named browser session, file
opened from disk, network Offline, reopened, State changed through edit-open (question
shown) to cal-one, Accept both nights clicked (cal-result; URL, `data-state` and
`data-theme` agreed), screenshots at 390 and 1440; requests by type: 1 `file:` document,
3 `data:` images, 3 `data:` fonts, nothing else (`/tmp/d809-offline-61xljM`). The CLI's
known screenshot warning under network emulation appeared; the files exist and open.

## Independent critique
- Maker: anthropic/claude-opus-5-5. Reviewer: openai/gpt-5.6-terra, thinking medium
  (`node /git/maestro/routing/route.ts role checker --maker opus-5-5`).
- Command: `node /git/maestro/scripts/read-only-run.ts <worktree> review
  /git/maestro/skills/design-feature/reviewer-prompt.md "Design: <folder> … Images and
  manifest: /tmp/design-review-zmQ3U6/versions …" -- --model openai/gpt-5.6-terra --thinking medium`
- Evidence: `/tmp/design-review-zmQ3U6/versions` (manifest, 152 images: versions a and b ×
  38 states × default theme × 390 and 1440). Full verdict: `/tmp/d809-critique-1.txt`.
- First verdict, 2026-12-14: **FIXES**, two items. Checklist 1–4 and 6 passed; it judged
  the a/b differences genuine and the open choices correctly left to Robert.
  1. No visible, keyboard-reachable theme control (one-theme site). Fixed: the prototype
     bar now has a labelled Theme select, "Default (only theme)", kept in step with
     `?theme=` and `data-theme`; all 152 images recaptured.
  2. Offline proof covered only the host snapshots, not the generated versions. Fixed:
     `/tmp/d809-offline-EAjwiE` — a fresh named browser session, each version opened from
     disk, network set Offline before reopening, State changed to cal-one with the select,
     Accept both nights clicked (state became cal-result, URL and `data-state` agreed,
     notice shown), screenshots at 390 and 1440, network log lists only the `file:` page
     and `data:` image and fonts (`a-offline.txt`, `b-offline.txt`). The CLI's known
     screenshot warning under network emulation appeared; the files exist and open.
- Fixes-only re-check, same reviewer and command, 2026-12-14: **PASS** on both fixes
  (`/tmp/d809-critique-2.txt`). All 152 refreshed images inspected; the one-option Theme
  control judged acceptable prototype instrumentation.

## Comments and changes
| ID / source | Version / element | Original note | Agreed change and verification | Resolved |
| --- | --- | --- | --- | --- |
| herdr, Robert, 2026-12-14 | Edit raid scope box (both versions) | Change "This raid has two nights: Tuesday, Dec 15 and Thursday, Dec 17. Date and start time change on this night only." to more explicitly ask whether to change both events or just this one. | Visible question as the fieldset legend: "Make these changes to both nights, or just this one?"; line under it "This raid runs on two nights: Tuesday, Dec 15 and Thursday, Dec 17."; the date/start rule moved to the Both nights hint, "Date and start time still change on this night only." "Nights" kept as the site's word for a raid's dates. Checked edit-open, edit-changed, edit-order-error at 390 and 1440 (`/tmp/d809-word-JbiXSB`); synced. | Done, 2026-12-14 |

## Experiment
None.

## Open items
None affecting the approved scope.

## Build handoff
Merged folder/revision is the feature authority; DESIGN.md/live site govern site-wide
look. Reconcile issues and paused branches in prep before marking ready. Without a
conductor, the design session owns that follow-up. Later revisions use new issues/PRs.

Raid page people: the host snapshot predates
https://github.com/robpaolella/bureaucracy-forever/pull/827 (merged into the base after
approval), so its roster rows show Discord names. How people are named is not part of
this design; builds follow #827 (character name, Discord name underneath).

Officer's own time: the specimens were captured in guild time, so Schedule and Edit raid
show no local-time line. For an officer outside guild time, `RaidForm` already adds
"· <range> yours" beside the guild-time preview (PRODUCT.md: officer forms show guild and
local time side by side, each labelled). The follow-up night's Date/Start get the same
line, and the order and same-week error times follow the same rule. This applies the
existing site rule; it is not a design change.

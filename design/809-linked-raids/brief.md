# Design: linked raid nights

- Design issue: https://github.com/robpaolella/bureaucracy-forever/issues/809
- Revision: 1
- Replaces: none
- Source plan: https://github.com/robpaolella/bureaucracy-forever/issues/804 (decisions https://github.com/robpaolella/bureaucracy-forever/issues/804#issuecomment-7689436967, critique https://github.com/robpaolella/bureaucracy-forever/issues/804#issuecomment-7689670508)
- Base: `package/804-linked-raids`

## Job and audience
Officers and Raid Leads schedule a progression pair (for example Tuesday and Thursday) in
one go, set one core list for both, and change both nights at once or one night only.
Members see which nights belong together and can accept both with one press. Officers
running the roster can remove, add or answer for someone on both nights at once.
Success: a pair is made, edited and filled with no more effort than one raid, and nobody
is confused about which night an answer or change applied to.

Product facts: WoW Forever raid lockouts reset every Tuesday at 7:00 AM guild time
(Robert, 2026-12-14). A follow-up night must start after the first night ends and fall in
the same raid week (from one Tuesday 7:00 AM reset to the next). The reset stays at 7:00 AM
local guild time all year, so it moves with daylight saving (Robert, decision 4).

## Covers
| Build issue | Part of this feature | Out of scope |
| --- | --- | --- |
| https://github.com/robpaolella/bureaucracy-forever/issues/815 | Schedule raid's follow-up night (add, remove, defaults, both error messages, what members see), the partner night on the raid page and the calendar | Editing a pair, Accept both nights |
| https://github.com/robpaolella/bureaucracy-forever/issues/816 | Edit raid on a linked night: Both nights / This night only, the other-night-ended note, the order error, the skipped-night result | Discord update queueing (#814) |
| https://github.com/robpaolella/bureaucracy-forever/issues/817 | Accept both nights on the raid page and calendar rows: when shown, per-night result, partial save, overlap go-ahead, Undo | Discord wording (#810, bot #540) |
| https://github.com/robpaolella/bureaucracy-forever/issues/818 | Remove, Add someone and Answer for them on both nights; per-night result; someone on one night only | Move to stand-by and Change (unchanged, per night) |

## Boundaries and visual authority
- `DESIGN.md` and the live site govern the look; `PRODUCT.md` for voice and facts. Guild time
  wording, never "server" or "realm" time.
- Reused elements: RaidForm fields and the weekly-series scope radio cards
  (`components/raid/RaidForm.tsx`), Modal (`components/ui/Modal.tsx`), Toast with Undo
  (`components/ui/Toast.tsx`, `responseToast` in `lib/raids.ts`), Button variants, the
  Accept / Tentative / Absent segmented control (`RaidResponse.tsx`), calendar list rows
  (`components/calendar/RaidCardRow.tsx`), GiveUpSlotModal's overlap variant, RemoveSignup,
  AddSomeone, AnswerFor.
- Must not change: month view (one entry per night), Move to stand-by and Change, the
  single-raid flows when a raid has no partner.
- New kinds of element Robert is asked to approve: the follow-up night box in Schedule
  raid, the partner line / night switcher, the Accept both nights button, the both-nights
  choice inside Remove, Add someone and Answer for them windows, and (version b) the pair
  card on the calendar.
- The site says "Absent" where Discord says "Decline".

## States, themes and content
Sample pair: Onyxia's Lair, Tuesday Dec 15 and Thursday Dec 17, 8:00–11:00 PM PST guild
time. One theme (`default`). Every state at 390×844 and 1440×900.

| State slug | Role / situation | Content and wording | Actions / feedback |
| --- | --- | --- | --- |
| schedule-single | Officer, Schedule raid open | Single raid, "Add a follow-up night" button | Button adds the follow-up |
| schedule-pair | Officer | Follow-up box: Date Thu Dec 17, Start 8:00 PM, Remove; "Members will see" lists both nights | Remove returns to single |
| schedule-early | Officer | "The follow-up night has to start after the first night ends (11:00 PM guild time)." | Save refused |
| schedule-week | Officer | First night Mon Dec 21, follow-up Wed Dec 23: "The follow-up night has to be in the same raid week. Raids reset Tuesday, Dec 22 at 7:00 AM guild time." | Save refused |
| schedule-done | Officer, calendar | Both rows present; toast "Scheduled Tuesday and Thursday — Onyxia's Lair" | — |
| cal-none | Member, calendar | Neither night answered; Accept both nights shown | Press → cal-result |
| cal-one | Member | Tuesday accepted; Accept both nights still shown | Accepts Thursday |
| cal-both | Member | Both accepted; Accept both nights hidden | — |
| cal-locked | Member | Thursday sign-ups closed; button hidden | — |
| cal-cancelled | Member | Thursday cancelled; partner marked Cancelled; button hidden | — |
| cal-result | Member | Toast "You're in for Tuesday and Thursday — Onyxia's Lair" / "Tuesday: on the roster. Thursday: on stand-by for Healers." with Undo | Undo → cal-undo |
| cal-partial | Member | Thursday closed between load and press: Tuesday saved, "Thursday wasn't changed: its sign-ups have closed." | — |
| cal-overlap | Member | Overlap go-ahead window listing both nights' warnings, Go back / Answer anyway | — |
| cal-undo | Member | "Put back your answers for Tuesday and Thursday." | — |
| cal-officer | Officer, calendar | Officer view of the pair | — |
| raid-first / raid-follow | Member, raid page | Night 1 / Night 2 with its partner | Link to the other night |
| raid-both | Member | Both accepted | Button hidden |
| raid-other-cancelled / raid-other-ended | Member | Partner Cancelled / Finished | Button hidden |
| raid-result | Member | Result toast on the raid page | Undo |
| officer-raid | Officer, raid page | Roster with Manage sign-ups | — |
| edit-open / edit-changed | Officer, Edit raid | Both nights / This night only (Both picked) | Save |
| edit-other-ended | Officer | "Tuesday, Dec 15 has ended, so changes apply to this night only." | No choice |
| edit-order-error | Officer | Moving Thursday before Tuesday ends: order message | Save refused |
| edit-skipped | Officer | Toast: saved for Thursday; Tuesday skipped and why | — |
| remove-both / remove-one-night | Officer, Remove window | Choice (Both picked) / no choice for someone on one night | Remove |
| add-both | Officer, Add someone | Choice inside the window | Add |
| answer-for | Officer, Answer for them | Pick opens a small window with the choice; long Discord name | Save |
| roster-result / roster-skipped | Officer | Per-night result; skipped night named with reason | — |

No-permission: members never see officer actions (unchanged gating). Loading and errors
reuse the existing button pending state and error toasts.

## Host snapshot and offline proof
- Source: `origin/package/804-linked-raids` at 7c8cc16, sample data from `npm run db:local`,
  dev sessions (officer `ledgerline`, member `redtape`). Recipe:
  `.pi/skills/verify-guild/SKILL.md` (Launch, Doctor, snapshot, offline check, Cleanup).
- Evidence: `/tmp/verify-guild-8br9sL` — `launch.txt` Doctor PASS, `cleanup.txt` Cleanup
  PASS, live and offline PNGs at 390 and 1440 for each host, `offline-network.txt` shows
  only file and data: requests. Site stopped and network disabled for the offline check.
- The six host snapshots (`hosts/`) were removed at freeze; the approved `index.html` carries
  every part it needs, and its own offline proof is in `decisions.md`. Host parts used:
  - `hosts/raid-officer.html`, `hosts/raid-member.html`: raid head
    `main section.flex.flex-col.gap-4.md:flex-row` (title, time `span.tabular`, answer
    radiogroup), roster lists; captured dialogs stripped.
  - `hosts/calendar-member.html`, `hosts/calendar-officer.html`: list rows
    `ol.flex.flex-col.gap-3 > li`.
  - `hosts/schedule-modal.html`: Schedule a raid `<dialog open>` and its form.
  - `hosts/edit-modal.html`: Edit raid `<dialog open>` and its form.

## Confirmed decisions
Robert, in this tab, 2026-12-14 ("This plan looks pretty good"):
1. Month view stays as is: each night its own entry.
2. Accept both nights disappears once both are accepted; with one accepted it stays and accepts the other.
3. Answer for them on a linked night: the menu pick opens a small window (Both nights picked / This night only), then saves.
4. The weekly reset is Tuesday 7:00 AM guild time all year (it moves with daylight saving); the follow-up night must be in the same raid week.

Also accepted from the decisions list: Schedule raid's follow-up section (shared fields,
defaults, both error messages); Edit raid's choice uses the series question's radio cards,
date and time always this night only; Remove and Add someone ask inside their windows,
nobody is asked for someone on one night only; Accept both nights per-night toast with one
Undo and the partial-save message; overlap go-ahead reuses GiveUpSlotModal's overlap
window; a cancelled or finished partner stays linked and marked; "Absent" on the site.

## Real-site experiment
None.

## Open decisions
None. Robert picked version b on all four (5–8) and approved it; see `decisions.md`.

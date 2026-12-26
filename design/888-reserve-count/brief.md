# Design: reserve count and shared nights

- Design issue: #888 (the design folder number follows the loot-reserves issue this revises; rename the folder if Robert files a separate design issue)
- Revision: 1
- Revises: design 118 (reserve picker) and design 809 (linked raid nights). Where this folder is silent, those designs still hold.
- Status: for Robert's approval. Nothing is built.

## Job and audience
Officers and Raid Leads choose how many loot reserves each member gets for a raid, 1 to 5 (default 2).
Members pick that many different items. On a raid with a follow-up night, one set of picks covers both
nights: it is not one set per night. Success: an officer sets the number once on the form they already use;
a member sees one list of equal picks and never wonders which night it counts for.

## What the revision changes
| Earlier design | This revision |
| --- | --- |
| One hard (HR) and one soft (SR) reserve, two different slots | N equal slots labelled Reserve 1 to Reserve N. No "hard" or "soft" anywhere. Existing HR and SR picks show as Reserve 1 and 2, unchanged. |
| Per-night reserves on a linked pair (809 treated each night as its own raid) | One set per member for the pair. A pick saved on either night's page is the same pick. |
| Reserves switch only | The same switch, plus "Reserves per member" beside it. Count and switch apply to both nights. |
| Item pills "HR n / SR n" | One pill, "Reserved by n", which opens the names. |
| Lock 2 hours before the viewed night | Lock 2 hours before the first night of the pair (the first one that isn't cancelled). Officers can still change. |

## Product facts this design relies on (from the approved plan, BUF-39)
- Raising the count lets members add picks until the lock. Lowering is refused while anyone holds more picks than the new number, and the refusal names them.
- A late joiner (answered only for the follow-up night after the first night's lock) can't pick; an officer adds their picks.
- Pairs scheduled before this ships keep one set of picks per night until they end, with a notice.
- Kept as today: eligibility, trials, blocked items ("Previously won" and "not open"), win limits, the officer override, roster-only reminders.
- Bot and add-on only change wording; no new data reaches them.

## States
One theme (`default`, dark), 390 and 1440 wide, sample data only (Onyxia-style table, sample member names, sample dates). In `design.json`.

| State | Situation | What it shows |
| --- | --- | --- |
| schedule-form | Officer schedules a two-night raid | "Reserves per member" stepper (1 to 5, default 2) under "Reserves allowed"; follow-up block says reserves are shared |
| edit-pair | Officer edits a pair | "Both nights / This night only" stays, but the count and switch carry a "Both nights" badge and are not part of that choice; the stepper works, and raising it says members can add until the lock |
| edit-lower-refused | Count lowered below what members hold | Refusal naming the members; nothing saved |
| edit-older | Officer edits a pair scheduled before this change | Notice that each night keeps its own reserves; count is per night |
| series-form | Officer schedules a series | Count copied to each raid; raids already scheduled keep theirs |
| picker-1, picker-2, picker-3, picker-5 | Member's picker at each count | That many equal rows (a full-width list, so no count leaves a lone card on a second row); the fourth pick on a 3-count raid is refused with "This raid allows 3 reserves." |
| picker-followup | Member opens the picker from the follow-up night | Says the picks count on both nights and names the first night's lock |
| section-night1, section-followup | Raid page for each night | The same three picks, tagged "both nights" |
| locked-followup | After the first night's lock, viewing the follow-up | Message names the first night's lock |
| locked-officer | Same, as an officer | Locked message with "Reserves for" and Change reserves still there |
| first-cancelled | First night cancelled | Lock moves to the follow-up; picks count for that night only |
| late-joiner | Joined only the follow-up night, after the lock | Locked; contact an officer to add picks |
| officer-list | Officer's Who reserved what | By member (3 picks each) and By item |
| older-pair | Member on an older pair | Notice; one set per night, count 2 |
| bot-reminder | Discord DMs | Reminder for a single raid, a pair, a pair with a cancelled night; removed-reserve line |

Not applicable: loading, empty loot table and loot switched off (the section does not appear, as today).

## Prototype
`index.html` is self-contained (fonts and styles inline, no scripts from outside, no network). Pick a state in the purple bar (`?state=<slug>` also works). Live: the count stepper and switch; Save in the edit form (try lowering the count); the picker (search, Add, Remove, "Reserved by n", a refused fourth pick, Save reserves); the officer's By member / By item toggle. The purple bar is prototype instrumentation, not site UI. Screenshots show each state's resting view.

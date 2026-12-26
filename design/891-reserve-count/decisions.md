# Design decisions: reserve count and shared nights

- Design issue: #891 (related build issue: #888); revises designs 118 and 809
- Revision: 1; replaces: none (118 and 809 stay in place as history)
- Status: **for Robert's approval**. Only Robert merging the design PR approves it for building.

## Decisions already made (Robert, approving BUF-39's plan)
1. Reserves per member is set per raid, 1 to 5, default 2. Series raids copy it. Existing raids read 2.
2. A two-night raid has one shared set of picks for both nights, not one set each night.
3. Pair lock: 2 hours before night 1. An officer adds picks for anyone who joins only night 2. (Option "before-night-1".)
4. Pairs scheduled before release keep one set per night until they end. (Option "keep-per-night".)
5. Lowering the count: refused while anyone holds more picks, and the refusal names them. (Option "refuse".)
6. All picks are equal (BUF-23's rule is kept).

## Choices this design makes that were not decided yet (please confirm or change)
| # | Choice | Why |
| --- | --- | --- |
| A | "Hard"/"soft" words are dropped everywhere. Slots are "Reserve 1 to N". Saved HR and SR rows show as Reserve 1 and 2. | All picks are equal now; the old words would imply a difference. |
| B | The stepper sits directly under "Reserves allowed" and disappears when the switch is off. A switched-off raid keeps saved picks, as today. | Keeps the count next to the one control it depends on. |
| C | In Edit raid, the count and switch are outside the "Both nights / This night only" choice and carry a "Both nights" badge. | Shared picks make a per-night count meaningless. |
| D | Series form: new raids get the number; raids already scheduled keep theirs. | Avoids a series edit lowering counts under saved picks. Needs Robert's yes. |
| E | Pickers can save fewer than N picks. "3 of 3 picked" is shown in the section and picker. | Members add the rest later until the lock. |
| F | Item pill reads "Reserved by n" (one pill, names on tap), replacing HR n / SR n. | There is one kind of reserve now. |
| G | Lowering refusal lists up to four names then "and N more". | Keeps the message short; officers see the full list by member. |
| H | If night 1 is cancelled, the lock moves to night 2 and picks count for night 2 only. | Plan spec: lock follows the first night that isn't cancelled. |
| I | Older pairs show a notice on both nights and the officer's Edit raid; the count there is per night. | The older-pairs answer needs a visible signal so members aren't surprised. |
| J | Reserve slots are a vertical list of full-width rows (Reserve 1 to N, item, Remove), not a grid of cards. | A grid left a lone card on its own row at 5 (and at 3 on phones). Rows look the same at every count and keep 44px touch targets. Robert's feedback on revision 1. |

## Bot words
Reminder: "You haven't picked all your loot reserves for **{title}**." For a pair whose other night is on, the title is followed by "on **Tuesday, Dec 15** and **Thursday, Dec 17**" and "Your picks count on both nights." One reminder per member per pair. Removed reserve: "Removed your reserve on **{item}**: {reason}." Words never give a count and never say hard or soft.

## Evidence
- 19 states at 390 and 1440 wide: `screenshots/approved/` (38 images, manifest). All inspected; the purple prototype bar is instrumentation.
- `index.html` has no network requests (fonts and styles embedded). Interactions checked by driving it in headless Chrome: on picker-3 the fourth Add shows "This raid allows 3 reserves. Remove one to add another."; in edit-pair, lowering to 2 and saving opens the refusal.
- Not done: no independent critique run yet and no real-site capture; the live build follows after this merges. Wowhead icons are stand-in initials, not real icons.

## Build handoff
Site part (BUF-39 part 2) builds from this folder once merged; its screens must match these states. Copy listed here replaces the same strings in `content/reserves.ts` for the screens shown.

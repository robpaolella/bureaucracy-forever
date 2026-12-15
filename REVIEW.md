# Review guidance — guild site

Project rules the `review` skill weights on top of its generic checklist.
Flag each violation with file:line and the concrete failure.

## Access control
- Anything under a members or officers route needs a gate in `proxy.ts` / `lib/auth/gate.ts`,
  not only in the component. A page that hides content client-side is still exposed.
- The Members area is for Guild Members and officers only: role `social` (signed in without
  Guild Member) gets a 404 on every `/members/**` page and a 403 from the routes behind them.
  Each page and route checks the role itself before reading data, since a percent-encoded
  path can slip past the proxy's path test.
- `/api/bot/*` accepts only the bot's shared secret (SYNC-SPEC §2).
- `/api/helper/*` accepts only a live helper key (`bfh_…`, ADDON-SPEC 7.1) whose owner is an
  officer or an eligible Raid Lead, checked by `guardHelperRequest` in `lib/helper-api.ts` on
  every route through `canStoredUserAccessOfficerArea`. It never accepts the bot's secret or a
  session cookie.
- No other route should accept a Bearer token: `rejectsBearer` in `lib/auth/gate.ts` refuses
  one everywhere else. Flag any widening of that exception.

## Time handling
- Availability is stored in member-local time: one row per member, `slots` keyed `day:slot`
  (day 0 = Monday, 48 half-hour slots) in that member's own `timezone`, converted on read. Flag any UTC normalisation of availability slots. It shifts painted
  weeks when US and EU clocks change on different dates.
- Times render in the viewer's zone with its label, guild time on hover, tap and focus and in
  the accessible name (`components/time/LocalTime`). Before the zone is known, or when it is
  guild time, guild time shows once, labelled "guild time". Officer scheduling forms (raid
  form, series form, raid planner) show both side by side, each labelled. Flag any unlabelled
  time render.
- Guild time comes from `GUILD_TIMEZONE` in `lib/config.ts`. Flag any page that derives or
  hardcodes the zone itself.

## Design system
- No arbitrary hex values or one-off spacing in JSX. Use the tokens (`app/tokens.css`,
  `tailwind.config.ts`).
- Real `<button>`, `<a href>`, `<input>` + `<label>`. No clickable divs, no missing labels.
- Hit targets under 44px fail, except the availability grid cell.
- Status is never color alone. Every status pill carries a word.
- Class colors only for names and role counts, never as a background fill. No Blizzard or
  WoW assets.

## Migrations
- Production runs `prisma migrate deploy` on every Vercel production build. A migration that
  drops, renames or truncates reaches live data on merge. Treat it as Blocking unless the PR
  says how the data survives.

# Log

## 2026-12-14
- Implemented and pushed `302e106 feat(roster): answer linked raid nights together`.
- Targeted Vitest (80 tests) and typecheck passed before the commit.
- First local verification run cleaned up PASS at `/tmp/verify-guild-SoZtu5`; it demonstrated unlinked controls remain unchanged.
- Second local verification run is active: `/tmp/verify-guild-LsUrpm`, local server `http://localhost:33913`, browser session `guild-verify-guild-LsUrpm`. It must be cleaned up before handoff unless successor takes it over (preferred: clean and relaunch). The fixture has no linked raid. Schedule raid was explored: use first night Tue evening and follow-up Thu evening after that Tuesday reset; prior attempt used Monday and was correctly rejected as crossing reset.
- Current Git state is clean and branch pushed. No PR exists.

## 2026-12-15
- Synced `origin/package/804-linked-raids` (merge `da1faae`) and retained both intents without conflicts.
- Local linked-pair proof: scheduled Wednesday/Thursday Onyxia nights through the officer UI; Add someone defaulted to Both nights and saved Addendum to both; Answer for them opened its Both nights window and saved Tentative to both. Captures and snapshots: `/tmp/verify-guild-IE22K5`; Cleanup PASS.
- Added visible `Add them to` label (the previous legend was screen-reader-only) and formatted API enum roles as site labels (`Healer`, `DPS`) in result toasts. Targeted tests and all Checks passed: lint, typecheck, 3577 tests (754 intentional integration skips), build.
- Next: independent review, PR targeting `package/804-linked-raids`, merge when allowed.

## 2026-12-16
- PR is https://github.com/robpaolella/bureaucracy-forever/pull/856, targeting `package/804-linked-raids`; `pr-check` passed before the base sync.
- Review initially found incorrect partial/all-skipped toast success headlines. Fixed in `d7987da`: one changed night names that night; all skipped uses stop tone; Answer for them resets to Both nights after Save/Cancel. Claude Sonnet 5.5 fixes-only re-check: READY.
- Synced #855 (`f7be180 feat(raids): edit linked nights together or separately`) with no conflicts, producing merge `0c71e68`; it changed linked-edit route/domain files only, not this roster feature.
- Full Checks on `0c71e68` pass after `npm exec prisma generate` refreshed the generated client: lint; typecheck; 3,598 tests (806 integration skips); build. The initial typecheck failure was stale generated Prisma types after upstream schema changes, not source errors.
- Branch pushed and clean at `0c71e68`; conductor asked to merge #856 after this sync. Next: verify PR review record remains valid for merge commit, run `pr-check` if necessary, then report to conductor; do not merge unless conductor directs.

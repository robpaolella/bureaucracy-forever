# Log

## 2026-12-14
- Implemented and pushed `302e106 feat(roster): answer linked raid nights together`.
- Targeted Vitest (80 tests) and typecheck passed before the commit.
- First local verification run cleaned up PASS at `/tmp/verify-guild-SoZtu5`; it demonstrated unlinked controls remain unchanged.
- Second local verification run is active: `/tmp/verify-guild-LsUrpm`, local server `http://localhost:33913`, browser session `guild-verify-guild-LsUrpm`. It must be cleaned up before handoff unless successor takes it over (preferred: clean and relaunch). The fixture has no linked raid. Schedule raid was explored: use first night Tue evening and follow-up Thu evening after that Tuesday reset; prior attempt used Monday and was correctly rejected as crossing reset.
- Current Git state is clean and branch pushed. No PR exists.

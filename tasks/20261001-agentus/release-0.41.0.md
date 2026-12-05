## Highlights
- Unroll folded session groups in doubling steps instead of showing every hidden row at once.
- Add a global Skills page in Settings, built from Hermes' own merged catalog and usage counts.
- Harden persisted rail preferences and server-side write gates for skills.

## Changes
- Session rail now starts at five rows and grows to 10, 20, 40, 80, then a hard ceiling of 100 with each 「再显示 N 条」 click; 「收起」 returns to five. The absolute limit is kept per group in `hermes-studio.railMore`, survives reloads and session changes, and migrates the old expanded `true` value to an all-visible sentinel.
- The rail button now counts the rows the next click will actually reveal, so pinned active or approval rows no longer inflate the label. Search still shows every match, and the button stays hidden while searching. Workspace, archived, and stage groups keep separate persisted keys.
- Settings gains a 「技能」 page: category and source filters with counts, search, sorting by usage / name / last used, a detail pane using the existing Markdown renderer with frontmatter and file tree, and a compact usage view. External skills are read-only until explicitly unlocked.
- New REST endpoints under `/api/skills` expose the merged catalog, usage, content, external directories, and gated writes. Counts come only from `use_count`; view and patch counters are not exposed.

## Fixes
- Rail pruning no longer drops a persisted limit when a group arrives late, a search narrows the visible list, or the operator switches between workspace and label grouping.
- Skills writes now require an explicit confirmation token on every mutating route, including toggle. External and locked skills are rejected server-side until `/api/skills/unlock` grants a short-lived write permission.
- The skills file tree now stops at its 300-entry cap inside a single large directory and skips out-of-root symlinks instead of failing the whole detail request.
- The usage chart labels its daily bars as the number of skills last used that day, since Hermes stores only cumulative `use_count` and one last-used timestamp.

## Notes
- Install: `npx hermes-studio@0.41.0` or `npm i -g hermes-studio@0.41.0`.
- No new Hermes fork build in this release; the integration build remains pinned to `studio/v0.23.0/merge-20261201-1913`.
- Restart required: this release changes server code. Promoting it to `:8788` will restart the cockpit and interrupt running slots; they resume afterwards. This release itself does not promote or restart anything.
- No cockpit CLI command or contract changed, so the bundled `hermes-studio-cockpit` skill is unchanged.
- Regression note: `rail-breakpoints` (10 passed / 1 failed) and `permission-echo` (49 passed / 4 failed) show the same failures on the v0.40.0 baseline; they are pre-existing and unrelated to this release.
- Full changelog: https://github.com/hermes-studio-org/hermes-studio/compare/v0.40.0...v0.41.0

---

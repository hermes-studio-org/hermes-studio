## Highlights

- Add a standalone Agent workflow panel with template management, instance history, DAG editing, human gates, node replay and judge verdicts.
- Accept judge output against an explicit completion contract with four verdicts, evidence, prompt-injection guards and in-place human rework.
- Return from `session send` immediately; the command stays available and `--reply-on-done` only adds a completion pushback.
- Fix four call behaviours: button barge-in by default and placed first, caption mode remembered, idle state after the model finishes, and chord up / keyboard down halved.
- Trim builtin templates from four to two and unify the product name as Agent workflow, keeping the retired long flows as QA-only fixtures.
- Add a settings gateway restart button with a confirmation dialog, CLI-first graceful drain, kickstart fallback, authentication and a 30-second throttle.

## Changes

### Agent workflow panel (2.0)

The old "apply a workflow inside a session" flow is gone. A global panel in the rail now owns templates and instances; the session list is unchanged. Operators can create and edit a DAG, start an instance, decide human gates, inspect each node's stored output, replay node chat in the same transcript renderer used by sessions, and read the judge verdict in-panel. One instance shares one agent session; node outputs are snapshotted and remain the authoritative input for downstream nodes. New wire events (`workflow-started` with an instance id, `workflow-instance`, `workflow-node`) and commands carry the lifecycle.

### Judge acceptance

A node is no longer complete just because the prompt returned. The engine uses gate-first progression with four verdicts — `done`, `blocked`, `continue`, `wait` — plus a completion contract and evidence requirements. `blocked` reuses the human gate in place instead of creating a new node; `continue` is fail-open and cannot skip a pending human gate. Judge prompts use a randomized fenced boundary and a system-level anti-injection section, parse the last balanced verdict object, and never leak vendor error bodies into the transcript. Errors are carried as structured outcomes (`TurnOutcome`) rather than free text.

### Gateway restart button

The settings page now has a `Gateway 重启` section with a required second-confirmation dialog modelled on the classic Echo Studio settings surface. The server authenticates every request, accepts only POST, throttles to one restart per 30 seconds (including an in-flight guard for long drains), and prefers `hermes gateway restart` — which asks the external supervisor to SIGUSR1-drain and relaunch. Only when no CLI can be probed (read-only `gateway status`) does it fall back to `launchctl kickstart -k`, which interrupts running turns immediately. The dialog states both possible costs up front, because the actual strategy is decided at click time. Studio's WebSocket stays connected, but running sessions go cold and require `resume` afterwards.

### Template trimming and naming

Builtin templates are now `builtin.quickstart` (快速体验 Demo, 3 nodes / 1 gate) and `builtin.release-lite` (GitHub 研发流程, 5 nodes / 2 gates: read issue → decide approach → implement and self-test → release confirmation → release notes). The three long templates — `builtin.release`, `builtin.issue-triage`, `builtin.news-holdings` — are no longer built in. Their definitions live on only as QA fixtures so long-flow rerun, terminate and isolation stay covered; the fixtures clean themselves up after each E2E run. All user-facing strings use "Agent工作流" with no space or particle.

## Fixes

- `session send` no longer waits for the turn to finish; it waits only until the turn starts. The command is preserved, and `--reply-on-done` retains the completion pushback for scripts that want it.
- Call: key/button barge-in is the shipped default and the first option; caption mode persists in server-side call settings instead of browser-local storage; after the model finishes the UI returns to idle instead of showing "在听你说"; the thinking chord is raised and the keyboard-typing cue halved.
- Workflow canvas: the DAG editor fits nodes correctly at small zoom and no longer clips the first/last node; a sticky gate dock no longer covers the composer; a new instance is selected using the `workflow-started` receipt rather than guessing from the definition id.
- Gateway review findings: the 30-second window now also blocks a second request while a long restart is in flight; the confirmation copy never promises graceful drain based on a probe that may fail; the destructive button's hover styling is no longer overridden; CLI generation order uses mtime instead of hash lexicographic order; 502 receipts no longer echo tracebacks or local paths.

## Notes

- Install: `npx hermes-studio@0.28.0` or `npm i -g hermes-studio@0.28.0`.
- Fork build: `studio/v0.23.0/merge-20261124-1432` on `LiangYang666/hermes-agent` — **unchanged in this release**; no new fork tag or fork Release was produced. All `yl-dev/v0.23.0/*` branches are already inside that tag.
- CLI workflow capability — creating templates, starting instances and querying node parameters from the command line — is **not shipped in this release**. It is tracked as a TODO in `TASKS.md`. The web panel and the WebSocket commands are the supported surface today.
- Verification on dev `:8901`: workflow engine QA 46/46, real-WebSocket E2E 33/33, gateway controller QA 13/13, `reply-on-done` 37/0, cockpit CLI sweep 95/0, smoke PASS, typecheck/build/bundle-integrity PASS. Real-browser review covered the gateway dialog, cancel path, logged-out state and 429/502 receipts; no real gateway restart was triggered during QA.
- Independent review of the gateway line returned `changes-requested` with two majors; both were fixed and covered by new QA cases before release.
- This release changes `packages/server`, so the running `:8788` service must be restarted before the Studio side takes effect. Running slots disconnect and resume automatically; a hard refresh is needed to load the new web bundle. The gateway restart button itself controls the separate Hermes gateway job and is not used to restart Studio.
- Full changelog: https://github.com/hermes-studio-org/hermes-studio/compare/v0.27.5...v0.28.0

---

发布回读（内部记录，不进入 Release 页面）：

- tag: `v0.28.0` → `614c1c1`（注解对象）
- tag object: `git cat-file -t v0.28.0` = `tag`
- npm shasum: `f1a36c418592d1c03a30514d02bbd702dbcafc9a`（版本端点 200、根 packument latest=0.28.0 且 `time` 有该版本）
- CI: run `46241131949` failure —— `voice-smoke` 一条断言仍钉旧出厂唤醒词 `hi, Tus`，与本版通话线改成「摇摇」冲突；上一版 run `46120249503` 全绿，属本版独有的测试契约漂移。修复已落本地分支 `fix/v0.28.0/voice-smoke-wake-default`（断言改「摇摇」+ 新增旧值迁移用例），本地 `voice-smoke` 80/80 PASS；未 merge main、未 push，等是否发 0.28.1 的指令。
- 闸门: 建 Release 前 `SKIP_NET=1` 10 passed / 0 failed / 1 warn GREEN；建 Release 后完整闸门 13 passed / 0 failed / 1 warn GREEN。
- Release: https://github.com/hermes-studio-org/hermes-studio/releases/tag/v0.28.0 （标题 `0.28.0`，非 draft）

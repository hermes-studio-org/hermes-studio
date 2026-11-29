## Highlights

- Sending to a session whose previous turn was lost in a restart no longer opens a dialog or stalls forever — the cockpit discards the lost turn and delivers your message automatically.
- Unattended and cross-session deliveries now settle lost turns instead of blocking the FIFO, so CLI scripts, timers and delegations can't wedge a session.
- The CLI gains `session discard-lost-turn` for the explicit, scriptable acknowledgement when you do want to decide yourself.

## Changes

- Editor sends, REST prompts and `--interrupt` sends that hit a lost turn now discard it and re-send your message once, with a non-interrupting notice in the stream. The message is logged once and echoed once — never twice.
- Cross-session `session send` that hits a lost turn discards it and, with `--reply-on-done`, returns an explicit not-delivered receipt to the caller instead of silently re-sending. It is never silently assumed delivered.
- The Hermes gateway classifies a `unknown` turn by whether it can still be recovered, not just by who submitted it: CLI/panel deliveries that were lost in a restart are now settled as interrupted and the FIFO moves on. Cron, automation, webhook and kanban behaviour is unchanged, and a kanban card with an external retry still pauses as before.
- `hermes-studio session discard-lost-turn <id>` acknowledges a lost turn through the agent's own non-interactive discard. It is an operator-only verb (an in-session agent is refused with a stable code).

## Fixes

- A lost turn no longer leaves an idle-only session wedged behind an `unknown` fence with no recovery path (#123).
- A rejected send no longer loses the operator's words or drops a red `Internal error` bubble into the transcript; the #122 dialog remains only as a fallback when the automatic discard fails or the one retry also hits a fence.
- The automatic re-send keeps the per-message idempotency key, so a replayed queue row within the window cannot deliver the same words twice.

## Notes

- Fork build: the `studio/v0.23.0/merge-20261130-0022` tag on `LiangYang666/hermes-agent` (base Hermes `v0.23.0`), replacing `studio/v0.23.0/merge-20261129-2141`. It adds the gateway-side automatic settlement of lost `unknown` turns for CLI/panel principals. See the fork Release.
- This release changes `packages/server`, `packages/shared`, `packages/web` and the CLI, and ships a new fork build: **it needs a `:8788` restart and a gateway restart to take effect** (see Upgrading).
- Install: `npx hermes-studio@0.30.0` / `npm i -g hermes-studio@0.30.0`.
- Full changelog: https://github.com/hermes-studio-org/hermes-studio/compare/v0.29.2...v0.30.0

## Upgrading

This release changes the server and the Hermes gateway build. Restarting is required; in-flight turns on `:8788` are interrupted and then resumed automatically.

- Promote the cockpit to `v0.30.0` (restarts `:8788`). Before the restart, finish or save any turn you care about.
- Install and restart the gateway so it loads the new fork build; then verify `hermes gateway status` matches and `hermes --version` reports the new commit.
- After restarting, hard-refresh the browser (Cmd+Shift+R) to pick up the new front-end asset.

---

发布回读（内部记录，不进入 Release 页面）：

- 版本：v0.30.0（待发布，本节发版后补 tag / shasum / CI / 闸门 / Release 链接）
- fork 新 tag：`studio/v0.23.0/merge-20261130-0022` → commit `5691f0f56f`（注解 tag，远端 `.object.type` = `tag`），fork Release 已建（非 draft）；fork 特性提交 `9161377288` 在 tag 内
- dev 验证：feature `3c523d3`、merge `7c4eb6a`；typecheck 0 error、build PASS（bundle-integrity PASS）、voice-smoke 84/84、auto-recover 17/17、reply-on-done 40/40、cockpit-cli-sweep 95/95、session-verbs 22/22、浏览器 lost-turn-dialog 25/25
- 三份审查：A changes-requested（M2/MAJOR + n1/n2）、B changes-requested（同 M2 + CLI 授权 minor）、收尾审 approve-with-nits。M2 已修并经变异测试验证（变异版 dedup 转红 `user rows=2`，修复版 17/17）；n1/n2/N2/N4 已修；N1/N3（重发二次撞 fence 极罕见路径）记为已知 nit
- 需要重启：本版改了 `packages/server`、`packages/shared`、`packages/web` 且 bump 根 `package.json`，promote 会重启 `:8788`（槽位断后 resume）；gateway 因 fork 改动必须重启才生效。两者都需操作者在外部终端执行

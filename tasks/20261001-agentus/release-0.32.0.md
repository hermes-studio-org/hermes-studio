## Highlights

- Change a session's model and context window from the CLI, with script-friendly read-back and explicit errors.
- Open any chat or previewed image in one full-screen viewer with zoom, pan and keyboard controls.

## Changes

### CLI session model and context (#125)

`hermes-studio session model <id>` and `session context <id>` now read back the model and context budget that the cockpit already displays. Writes reuse the same server methods as the web picker: `session model <id> <provider/model> [--remember]` and `session context <id> --256k | --512k | --1m | --auto`. Only the three fixed tiers are accepted; anything else returns a structured `bad_budget` error instead of being silently clamped. Busy sessions return the existing `target_busy` code and no write is queued. Capabilities advertise both verbs, and cold sessions read back their pending model and remembered model window correctly.

### Unified image lightbox (#124)

Images in chat markdown, previewed Markdown files and the file preview now open one shared full-screen viewer. It supports a dark backdrop, Escape and backdrop dismissal, cursor-centred wheel zoom, two-finger pinch, drag pan, double-click fit/1:1, `+` / `-` / `0` keys, a failure placeholder and an "open original in a new tab" action. Linked images keep their link behaviour. A real-browser CDP sweep covers all three entry points, the controls, four viewport sizes and markdown link/code/table regressions; two-finger pinch was verified with CDP touch events, not a physical touchscreen.

## Notes

- **No new fork build**: the integration build pin stays at `studio/v0.23.0/merge-20261130-0940`. No gateway or Hermes fork restart is part of this release.
- **Restart required**: this release changes `packages/server`, `packages/web` and the root `package.json`. Upgrading a running cockpit on `:8788` requires a restart before the new routes and web bundle take effect; see Upgrading below.
- Verification: CLI model/context E2E 63 passed / 0 failed (isolated instance, both entry points, cold-slot read-back); image lightbox CDP sweep 46 passed / 0 failed (touch `VERIFIED` via CDP touch events); workspace-smoke 88/88, auth-smoke and package-smoke pass, cockpit session-verbs sweep, config sweep and usage-row sweep pass; typecheck and build pass. Two independent review rounds were run on both changes.
- Install: `npx hermes-studio@0.32.0` / `npm i -g hermes-studio@0.32.0`.
- Full changelog: https://github.com/hermes-studio-org/hermes-studio/compare/v0.31.1...v0.32.0

## Upgrading

Restart `:8788` after upgrading; skipping it leaves the old server routes and old web bundle in service.

1. Stop the running cockpit (or let its service manager restart it).
2. Start the upgraded build; for a source checkout: `bash scripts/dev.sh promote v0.32.0`.
3. Confirm `curl -s --noproxy '*' http://127.0.0.1:8788/healthz` returns `ok: true`.
4. Confirm `curl -s --noproxy '*' http://127.0.0.1:8788/api/version` reports the new commit, then hard-refresh the browser (Cmd+Shift+R).

Running sessions are briefly interrupted and resume automatically. The gateway and Hermes fork are unchanged and need no restart.

---

发布回读（内部记录，不进入 Release 页面）：

- 版本：0.32.0。bump 前 main 合并基线 `033d1af`（v0.31.1）。
- 分支：#125 `fix/v0.32.0/session-model-context-cli` @ `d372b80`；#124 `fix/v0.32.0/image-lightbox` @ `f63cc70`。
- 审查：第一轮双视角均 changes-requested；#125 修冷会话 pending 优先级、GET 用 fullInfo、握手模型持久化、busy 文案与冷会话 E2E；#124 修 npm script 注册、外层 Escape/draft 断言、pinch 失败转红、live 端口护栏与 fitScale 限幅。收尾复审双视角均 `approve-with-nits`、无 blocker/major：#125 冷/活优先级、fullInfo 作用域、models 持久化复核通过；#124 drawer/draft 复合断言能区分内外层、pinch 失败必转红。剩余 nits（TOCTOU 窗口、writeOk 粒度、sweep 自起实例等）不挡发版，留下一轮。
- 回归：隔离 :8907 实例 + Edge CDP :9333；首轮 image sweep 因 docs 树 dist 尚未重建读到旧包而红，build 完成后复跑 46/0。`cockpit-session-verbs-sweep` 在本 agent 环境继承 runtime 标记时 12/10 红，清掉 `HERMES_SESSION_*` / `HERMES_STUDIO_SESSION_ROLE` 后当前树 22/0、v0.31.1 基线同参数 22/0；`config-sweep` 当前树与 v0.31.1 基线同为 10/16、失败名单逐条一致，均为既存/环境问题，非本轮回归。
- 不 promote、不重启网关/8788；发版后另给重启清单。

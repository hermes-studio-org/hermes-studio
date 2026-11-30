## Fixes

- An `unknown` turn lost across a restart no longer hangs its callers. Auto-settlement is now limited to turns that truly have nobody left to answer them: automation deliveries (cron / webhook / Kanban-with-marker) and fire-and-forget CLI sends. Viewer-backed panel turns, API/webhook/Bot waiters, local-worker replays and person turns keep their `unknown` state and pause the queue for their observer to resolve or Discard.
- Restores the 20 gateway contract tests that the previous auto-settlement change had broken, and releases the observers (waiters) that it could strand forever.

## Notes

- **New fork build**: integration build pin moves from `studio/v0.23.0/merge-20261130-0022` to `studio/v0.23.0/merge-20261130-0940` (base Hermes `v0.23.0`). The fork patch narrows lost-turn settlement (see above); this is the fix for the waiter hang reported after 0.30.0.
- This release changes only docs + the pinned fork build; the cockpit (agentus) runtime code and npm tarball are otherwise unchanged from 0.31.0. **No `:8788` restart is needed for the agentus code** (no `packages/server` / `packages/shared` change); however, bumping the root `package.json` means a promote would still be treated as a start-shape change. The fork fix takes effect when the gateway next loads the new fork build.
- Verification: 21 target tests + 61 gateway contract tests (2 skipped) green on the fork; mutation — restoring the old wide predicate — turns exactly 3 guard tests red (the waiter hang + 2 observer contracts), and reverting restores green; one independent review round (approve-with-nits) plus full fix of its minor/nit findings.
- Install: `npx hermes-studio@0.31.1` / `npm i -g hermes-studio@0.31.1`.
- Full changelog: https://github.com/hermes-studio-org/hermes-studio/compare/v0.31.0...v0.31.1

---

发布回读（内部记录，不进入 Release 页面）：

- 版本：v0.31.1，纯 agentus 文档/pin patch（无 `packages/*` 运行时改动）；fork 新构建 `studio/v0.23.0/merge-20261130-0940`（特性 `1497cdb376` → merge `86790da482`），fork Release 已建、远端 tag `.object.type`=`tag`。
- 变更：fork `settle_candidates` 从"所有 unknown 结算"收窄为 `is_unattended or is_cli_panel_send`（`uid:` + 裸 `uuid4().hex`）；2 个旧测试 shape 对齐、新增纯函数边界单测、过时 docstring/注释全改。
- 审查：`deleg_afdd8e39` verdict `approve-with-nits`，无 blocker/major；minor #1（"panel mint uuid4().hex" 理由错误）经查证 panel 用 dashed UUID 且 viewer-backed、保持 pause 本就正确，判据逻辑不动、只改注释；minor #2 加边界单测；nit #3/#4 过时文案全改。收尾回归 21 + 61 passed、2 skipped、diff clean。

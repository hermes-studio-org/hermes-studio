## Fixes

- The settings-page "Restart gateway" button no longer gets refused when a turn is running (including the operator's own Main Bot session). The server now passes the CLI's skip-confirmation flag, so the operator's dialog confirmation is honored instead of the CLI asking a second time with no terminal to answer on.
- A failed restart whose output begins with the CLI's `--yes: restart proceeds` banner no longer shows that banner as the error — the real cause is surfaced.

## Notes

- This release fixes the cockpit restart route only. **No new fork build**: the integration build pin is unchanged at `studio/v0.23.0/merge-20261130-0022` (base Hermes `v0.23.0`) from 0.30.0.
- This release changes `packages/server`: it needs a `:8788` restart to take effect (see Upgrading). The gateway process itself does **not** need restarting for this fix — it is a Studio-server change.
- Install: `npx hermes-studio@0.30.1` / `npm i -g hermes-studio@0.30.1`.
- Full changelog: https://github.com/hermes-studio-org/hermes-studio/compare/v0.30.0...v0.30.1

## Upgrading

This release changes the server's restart route. Restarting `:8788` is required; in-flight turns are interrupted and then resume automatically.

- Promote the cockpit to `v0.30.1` (restarts `:8788`). Finish or save any turn you care about before the restart.
- After restarting, hard-refresh the browser (Cmd+Shift+R) to pick up the new front-end asset.
- Separate from this fix: if you are also adopting the 0.30.0 lost-turn auto-recover behaviour, that needs the gateway restarted onto the new fork build — see the v0.30.0 notes.

---

发布回读（内部记录，不进入 Release 页面）：

- 版本：v0.30.1，feature `84c4406` → merge `fe1ee9f` → bump 提交（待填）→ 注解 tag v0.30.1（待填落点）
- 修复：gateway restart CLI 调用加 `--yes`（CLI 实测 `gateway restart --help` 列出 `-y/--yes/--interrupt`，guard 收到后 `print_warning` 不 exit）；safeOut 过滤 `--yes: .../proceeds` banner 避免掩盖真实错误
- fork pin 沿用 `studio/v0.23.0/merge-20261130-0022`（本版无新 fork build，Release Notes 明写）
- 审查：独立审查 approve-with-nits，无 blocker/major；N1（safeOut banner）已修并补 QA；N2（旧版 CLI 兼容）理论风险、pinned tag 已支持
- QA：gateway-restart 15/15（新增 --yes on restart / not on probes / N1 banner 三条，变异验证删修复精确转红）；typecheck 0 error、build PASS、voice-smoke 84/84、package-smoke PASS
- 判重启：本版改了 packages/server 且 bump 根 package.json（start shape 变化），promote 会重启 :8788；gateway 本身不需为这版单独重启

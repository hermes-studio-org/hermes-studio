# Studio UI: approvals, settings, gateway

Verified against the Studio dev UI at `:8901` (build 0.49.5). Labels below are the ones the
operator sees in Chinese.

## Approval settings live at three levels

| level | where | scope |
|---|---|---|
| This session | composer settings button (`chat settings` / 齿轮) → **permission mode** | current session only |
| This new session | 「new session」dialog → shield button (**权限模式 — …**) | the session being created |
| Default for new sessions | 设置 → **智能体** → **后端** → backend row → **默认权限（只影响新会话）** | future sessions from that backend |

**Per-session:** open a session, click the gear at the right end of the composer, and pick a mode
under `permission mode`. The list is whatever that agent advertised; do not assume fixed names.
The change is sent to the running session immediately.

**New session:** the shield button sits in the composer bar of the new-session dialog, with a
title like `权限模式 — Default`. The pick rides with the session when it starts.

**Default:** on the 后端 page each backend row has a `默认权限` select. `不指定` leaves the
agent's own default in place. Changing it affects **new sessions only**; existing sessions keep
their current mode. Choices come from that row's cached handshake, so a backend that has never
started may only offer `不指定`.

The CLI equivalent for the default is operator-only: `backend list` / `backend mode <id> <档位>`
refuse in-session agents with `agents_may_not_configure_backend`. Use the UI or an operator shell.

## Gateway restart

Path: 设置 → **智能体** → **后端** → the Hermes row → red **重启 gateway** button.

- The button exists on Hermes rows, not Qoder rows.
- It restarts the **shared gateway for every Hermes session**, not just that row.
- A confirmation dialog says active turns are drained first (may exceed 60 seconds) and can also
  be interrupted immediately; sessions go cold and need `resume`.
- If the receipt says 「已受理、稍后生效」, the request was accepted and will complete when active
  turns finish. Do not click again; the button stays disabled until refresh.
- There is a 30-second cooldown between restart requests.
- This is an operator action. Do not trigger it from an agent unless the operator explicitly asks.

## Other settings worth knowing

- **退出登录**: 设置 → **账号与安全** → **账号**; it signs out this browser only. It does not
  stop agents, the server, or the gateway.
- **Account / login sessions / lockout:** same 账号与安全 section.
- Backend row commands, homes, profiles, and cached handshakes are on 设置 → 智能体 → 后端.

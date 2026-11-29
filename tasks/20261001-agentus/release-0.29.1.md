## Fixes

- #122: sending a message to a session whose previous turn was lost in a restart no longer shows a bare `Internal error` bubble with no way forward. The editor prompt now reaches the same 「上一轮在重启时丢了 / 丢弃上一轮并继续」 dialog that the resume path already used.
- The three prompt entry points — editor composer, cross-session `session send`, and `--interrupt` — share `SessionManager.prompt()`, so all three now open the same discard dialog and carry a stable `lost_turn` signal instead of an opaque protocol error.
- A lost turn no longer leaves `session send --reply-on-done` callers hanging: they get one failure receipt that says the message was *not* delivered (and must not be blindly resent), rather than a bogus completion or no answer at all.
- The refused sentence is filed back into the operator's queue and held behind the dialog, so it is neither lost nor silently auto-resent: it goes out exactly once after the operator discards, and is withdrawn if the dialog is cancelled.

## Notes

- Install: `npx hermes-studio@0.29.1` or `npm i -g hermes-studio@0.29.1`.
- Fork build: `studio/v0.23.0/merge-20261124-1432` on `LiangYang666/hermes-agent` — **unchanged in this release**; no new fork build, tag or fork Release was produced. The increment is entirely in the cockpit (server + CLI + web + QA).
- Verification in the release tree: `lost-turn-dialog` 23/23 (5 consecutive runs, repeated across rebuilds), `reply-on-done` 40/40, `session-list-paging` 23/23, `cold-paging` 17/17, `voice-smoke` 84/84, `workspace-smoke` 88/88, `package-smoke` PASS, typecheck/build PASS. Mutation checks: removing the lost-turn settle / the `session-blocked` emission turns the new assertions red; restoring them returns both suites green. Three independent review rounds (R1 two views with major findings, R2 and R3收尾审, all findings fixed or consciously scoped out).
- Scope note: cross-session `send` keeps its immediate-200 "turn started" contract; a lost turn is a turn-internal refusal, so its result reaches the caller through the `--reply-on-done` receipt (with a not-delivered wording) and the page through the dialog, not through an HTTP 409. The `lost_turn` code is carried on the WebSocket `session-blocked` event and the resume 409.
- Issue review: #122 is delivered in this release. #120 remains OPEN, awaiting the upstream PR (Studio side already shipped in 0.27.5).
- Full changelog: https://github.com/hermes-studio-org/hermes-studio/compare/v0.29.0...v0.29.1

## Upgrading

This release changes `packages/server` and `packages/shared`, so a running `:8788` instance must be restarted for the new dialog and receipt contract to take effect. In this workspace the operator performs that restart explicitly; in-flight slots disconnect and resume, and the browser needs a hard refresh. No fork or gateway rebuild is required for this version.

---

发布回读（内部记录，不进入 Release 页面）：

- （待发布后填写）

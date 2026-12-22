# Cross-session handoff

`session send` is the gated write. It is ON by default on a fresh install (#163), because agents
and secretaries must be able to deliver messages without a manual toggle; two agents messaging and
waking each other costs tokens, so the operator can turn it off (`sends_disabled`) — do not work
around that.

```bash
"${STUDIO_COCKPIT_BIN:-$HOME/.hermes-studio/bin/hermes-studio}" session create <cwd> --title "…" [--backend <id>]
"${STUDIO_COCKPIT_BIN:-$HOME/.hermes-studio/bin/hermes-studio}" session send <id> "…message…" [--reply-on-done] [--wake] [--interrupt]
"${STUDIO_COCKPIT_BIN:-$HOME/.hermes-studio/bin/hermes-studio}" session wake <id>
"${STUDIO_COCKPIT_BIN:-$HOME/.hermes-studio/bin/hermes-studio}" session stop <id> [--close]
"${STUDIO_COCKPIT_BIN:-$HOME/.hermes-studio/bin/hermes-studio}" session replies list [--all] [--table]
"${STUDIO_COCKPIT_BIN:-$HOME/.hermes-studio/bin/hermes-studio}" session replies cancel <replyId>
"${STUDIO_COCKPIT_BIN:-$HOME/.hermes-studio/bin/hermes-studio}" session replies settle <replyId>
```

## Handing off a whole task

Use `session create` when the operator wants a visible slot he can click into, not a hidden
subagent.

1. **Create in the same cwd as the work.** The new session inherits that workspace's
   `AGENTS.md`, so standing rules arrive with it.
2. **Write the brief to a file and pipe it** (`session send <id> --wake < brief.txt`). A long
   inline brief gets mangled by quoting and shell history.
3. **Wait for `ready` before the first send.** A fresh slot is `starting` for a few seconds and
   refuses with `session not ready`; nothing was delivered. Check `session show` every ~8s until
   `ready`; do not rewrite or resend the brief while it boots.
4. **The brief carries everything.** The child shares nothing with your conversation: findings
   already established, exact deliverables, hard exclusions, and how to report back.
5. **Tell it to build its own plan card** (`update_plan` / `todo_list`) and mark steps as it goes.

The auto-title reads the first line of the delivered message and can overwrite `--title`;
either make that line a good name, or rename once after sending.

## `--reply-on-done`

Use it for any long brief. The call returns at once; the cockpit later drops a 【完成回推】
into your session and wakes you. The notice carries the target's last agent text (default
5000 chars, `HERMES_STUDIO_REPLY_BODY_MAX` overrides, truncation marked). Read the notice
first; re-read with `session messages` only for the full stream or a truncated body.

The receipt means the **whole dispatch chain is idle**: no running turn, queued completion,
in-flight subagent, or background job that would wake the target. If the chain never goes
fully idle, a neutral notice arrives after 30 minutes and a stop-waiting notice after 2 hours;
neither claims success. Close/failure/interrupt reports immediately.

Track or abandon receipts with `session replies list` / `session replies cancel <id>`. If you
interrupt a turn you were waiting on, cancel its receipt too. If the target itself already
delivered the result to you, the target can end the registration silently with
`session replies settle <id>` — it posts nothing to the origin. Fallback receipts (neutral /
timeout / idle done) never attach the same body twice: the first delivery carries the body;
later state changes say so and point at `session messages`, and a body already self-delivered is
replaced by a one-line status notice. No push-back does not mean no work was done — read
`session messages` proactively.

If `--reply-on-done` was omitted and the call hangs past your timeout, the message was still
delivered and the child is working. Do not re-send; confirm with `session show` and read
`session messages --tail 5`.

## Busy and cold

`target_busy` means the target is mid-turn and saw **nothing**. Wait for its completion notice
or ask the operator before interrupting; an interrupt throws away work in flight. `target_cold`
means no process: pass `--wake` or call `session wake` first.

## Clearing a plan card

`update_plan` refuses an empty `items` array: an empty list is not a plan. When a job is over
(finished, abandoned, or superseded), retire the card explicitly with the `clear_plan` tool
(MCP server `studio_plan`; search `studio_plan clear_plan` if deferred). Clearing removes the
live card only — the transcript keeps the history of what was done — and a later `update_plan`
starts a fresh card normally. Do not push a synthetic terminal row (a placeholder `completed`
or `cancelled` step) just to close the card, and do not rely on clearing being automatic when
a plan completes. The operator can dismiss the same live card from its × control (or
`session plan <id> --clear`); a backend that renders its own native ACP frames keeps its card,
so `clear_plan` is refused there.

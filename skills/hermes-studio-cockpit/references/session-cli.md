# Session CLI

All calls are `"${STUDIO_COCKPIT_BIN:-$HOME/.hermes-studio/bin/hermes-studio}" session <verb>`, with the session id as a plain
positional argument.

```bash
"${STUDIO_COCKPIT_BIN:-$HOME/.hermes-studio/bin/hermes-studio}" session list [flags]
"${STUDIO_COCKPIT_BIN:-$HOME/.hermes-studio/bin/hermes-studio}" session show <id>
"${STUDIO_COCKPIT_BIN:-$HOME/.hermes-studio/bin/hermes-studio}" session messages <id> [--tail N]
"${STUDIO_COCKPIT_BIN:-$HOME/.hermes-studio/bin/hermes-studio}" session plan <id> [--clear]
"${STUDIO_COCKPIT_BIN:-$HOME/.hermes-studio/bin/hermes-studio}" session model <id> [<provider/model>] [--remember]
"${STUDIO_COCKPIT_BIN:-$HOME/.hermes-studio/bin/hermes-studio}" session context-window <id> [--256k|--512k|--1m|--auto]
"${STUDIO_COCKPIT_BIN:-$HOME/.hermes-studio/bin/hermes-studio}" session rename <id> "…name…" | --auto
```

`messages` returns up to the last 40 rows by default; each row is complete, not truncated.
`--tail N` only reduces the row count. `meta.available` is the whole session's row count,
`meta.window` is how many rows this call actually read.

## Narrowing `session list`

| flag | effect |
|---|---|
| `--here` | only your own workspace — usually the first move |
| `--workspace <path>` | a different workspace |
| `--waiting` | sessions with an approval outstanding — **the operator's queue** |
| `--since 30m` / `2h` / `1d` / `2w` / `2026-10-17[T14:30]` | activity inside that window |
| `--created-since <same grammar>` | creation inside that window (a separate clock) |
| `--status running\|ready\|cold` | state; `cold` has no process, so `send` needs `--wake` |
| `--grep <text>` | title substring only; there is no transcript search here |
| `--sort last\|created\|name` | default `last` |
| `--limit N` | default 20, max 1000; larger values are refused, not clamped |
| `--offset N` | skip rows after filtering; pass `meta.next` back here |
| `--all` | include archived sessions (off by default) |
| `--include-self` | add your own row, marked `self` |
| `--by workspace` | bucket the page into `data.groups[]` |
| `--table` | human table instead of JSON — for the operator's eyes, not parsing |

**The clock trap:** a session waiting for an approval has no new messages, so its `lastAt`
goes stale. `--since 5m` will miss exactly the session that needs attention; use `--waiting`.

Filters apply to the whole scope before slicing. `session list` is paged; follow `meta.next`
with `--offset`. Pages are snapshots of a live cockpit, so re-check a set you depend on.

## Output and errors

stdout is exactly one JSON document:

```json
{"success": true, "data": {...}, "meta": {"schema_version": 3}}
```

Refusals use the same envelope with `success: false` and a non-zero exit. Branch on
`error.code`; `message` is for humans and may change. Human-only text goes to stderr.

| code | meaning / action |
|---|---|
| `no_identity` | not in a cockpit session; work locally |
| `bad_token` | token no longer matches a live session; re-read the environment or stop |
| `unreachable` | cockpit did not answer; one retry, then carry on |
| `sends_disabled` | operator turned messaging off; report it, do not work around it |
| `target_busy` | target is mid-turn and **saw nothing**; do not loop |
| `target_cold` | no process; use `--wake` or `session wake` |
| `out_of_scope` | archived or unknown; do not probe ids |
| `bad_request` | missing/empty argument or bad JSON; fix the call |
| `agents_may_not_configure_backend` | backend config is operator-only |
| `invalid_mode` | mode is not in that backend row's cached handshake |

## Scope: cockpit table vs Hermes state

| | `hermes-studio session …` | `hermes sessions …` / state search |
|---|---|---|
| store | cockpit `sessions` table (`HERMES_STUDIO_DATA`) | `$HERMES_HOME/state.db` |
| scope | sessions the cockpit created and shows | every session in that home |
| knows | live/cold, plans, approvals, workspaces | full transcripts, FTS |
| search | title substring only | full text |

Archived sessions are invisible here (`--all` overrides for one call), as are hidden system
sessions such as observer agents. A Hermes session never opened through the cockpit has no
row here. The bridge is the cockpit row's `acpSessionId`; ask the operator if you need it
rather than reading their `state.db` on your own.

## Worked example

```bash
"${STUDIO_COCKPIT_BIN:-$HOME/.hermes-studio/bin/hermes-studio}" session list | jq -r '.data.sessions[] | "\(.id)  \(.status)  \(.title)"'
"${STUDIO_COCKPIT_BIN:-$HOME/.hermes-studio/bin/hermes-studio}" session messages <id> --tail 10 | jq -r '.data.messages[] | "\(.role): \(.text)"'
```

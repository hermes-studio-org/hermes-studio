# Proactive watches (`watch`)

A watch is a persistent "keep an eye on this" object owned by **your session**. The Studio Watch
Runtime drives it even when nobody is typing (deterministic Sensor + scheduled read-only Patrol)
and wakes **your session** with a `【系统关注回推 · 非用户新消息】` turn when something important
happens. You do NOT poll for progress yourself: create a watch and end your turn.

## Commands

All commands put one JSON document on stdout: `{ success, data, meta }`. An agent only sees and
mutates watches it owns; the operator sees all.

```bash
CLI="${STUDIO_COCKPIT_BIN:-$HOME/.hermes-studio/bin/hermes-studio}"

# supervise a session — `--session` is the TARGET being watched; the watch owner defaults to YOUR
# session (omit `--owner`; pass `--owner <id>` only to name your own session explicitly).
# Sensor watches turn-end/error/approval/stuck on the target.
"$CLI" watch create --title "A 的实现进度" --mode supervise --session <sessionId> --goal "完成 A 并跑通测试" \
  --instruction "有进展就继续推进；需要我决定时把证据贴出来" --patrol-interval-ms 600000

# scheduled watch: at the due time the runtime wakes THIS session with your instruction
"$CLI" watch create --title "凌晨查上游 Release" --mode scheduled --at "2027-01-01T09:00:00+08:00" \
  --instruction "检查上游 Release；无新版就 watch finish --outcome closed_no_change；有新版就升级并继续监督"
"$CLI" watch create --title "每日检查" --mode scheduled --cron "0 9 * * *" --timezone Asia/Shanghai --instruction "..."

# periodic read-only patrol over this session (no schedule)
"$CLI" watch create --title "盯构建" --mode patrol --goal "构建通过" --instruction "失败时给证据并给修法"

# ordered / dependent watches: B waits for A (success); continue-on-failure lets it proceed anyway
"$CLI" watch create --title "B 的验收" --mode supervise --session <sessionId> --depends-on <A-watchId> --continue-on-failure

"$CLI" watch list
"$CLI" watch show <watchId>
"$CLI" watch update <watchId> --instruction "..."        # or --json '<patch body>'
"$CLI" watch pause <watchId>
"$CLI" watch resume <watchId>
"$CLI" watch patrol <watchId>                            # ask runtime to run a patrol check now
"$CLI" watch wake-now <watchId> --summary "..."          # manual wake of this owner
"$CLI" watch finish <watchId> --outcome done|closed_no_change|failed --summary "<one-line receipt>"
"$CLI" watch stop <watchId>
```

Common create flags: `--title --goal --instruction --mode supervise|scheduled|patrol|external
--session <targetId> --owner <ownerSessionId> --every <ms> --at <epochMs|ISO> --cron "<5 fields>"
--timezone <IANA> --patrol-interval-ms <n> --patrol-idle-backoff-ms <n> --patrol-max-checks <n>
--no-change-after <n> --no-patrol --wake-mode never|attention|terminal|both --cooldown-ms <n>
--merge-ms <n> --max-per-hour <n> --max-per-day <n> --depends-on <id,id> --continue-on-failure
--deadline <epochMs> --until "<text>" --key <idempotencyKey> --json '<whole body>'`.
`--session` is always the watched target; an agent's `--owner` defaults to its own session, and an
explicit different owner is refused with 403 — omit `--owner` instead of pointing it at the target.

## Verdicts and what wakes you

- `quiet`: no material change. **Never wakes you and writes no note**; a heartbeat alone is not progress.
- `progress`: meaningful progress. Folded into the panel/digest; never wakes you.
- `attention`: needs action (failed turn, pending approval, stuck turn, cron failure/incident,
  patrol judged owner action needed). Wakes your owner session subject to cooldown, merge window,
  hourly/daily budgets, wake mode, and quiet hours.
- `terminal`: goal confirmed complete (or a `turn-end` with no error/background work left).
  Wakes you only when wake mode includes `terminal`/`both`.

A scheduled watch ALWAYS wakes the owner at due time (exactly once, even across restart; missed
runs follow `missedPolicy=run_once|skip`), even during quiet hours/level off — but **user push**
still respects quiet hours. Scheduled and explicit wakes are not swallowed by quiet hours.

## Hard rules

- **Finish what you wake for.** When the wake arrives, read the evidence, act, then call
  `watch finish <id> --outcome ... --summary "..."`. A watch that is done should not keep waking you.
- **Busy owners are queued, never interrupted.** If you are mid-turn the wake waits; you will see it
  as the next turn.
- **Patrol is read-only.** It cannot message you, write files, or mutate anything; its evidence is
  Sensor deltas (recent messages/tool calls/last output/approvals/background).
- **Cron bridge** is an event source only: bind a watch with target `{kind:"cron", id:"<jobId>"}`;
  failed runs/incidents route to `attention`, successful output routes to `progress` (or `terminal`
  when `sensor.cronOnSuccess="terminal"`). Studio does not replace Hermes cron scheduling.
- Do not create watches just to poll every minute. Prefer Sensor + a 5–15 minute patrol interval;
  idle backoff grows automatically and consecutive no-change checks can auto-close.

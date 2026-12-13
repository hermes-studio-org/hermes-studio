# Agent 工作流 (template / instance / node)

The CLI and the web panel share one engine, so status and behavior cannot drift.

```bash
"$HERMES_STUDIO_COCKPIT_BIN" workflow template list [--table]
"$HERMES_STUDIO_COCKPIT_BIN" workflow template params <defId>
"$HERMES_STUDIO_COCKPIT_BIN" workflow template create <name> --nodes <json|@file> --edges <json|@file> [--description <text>] [--backend <id>] [--id <id>]
"$HERMES_STUDIO_COCKPIT_BIN" workflow template delete <defId>

"$HERMES_STUDIO_COCKPIT_BIN" workflow instance list [--status <s>] [--limit N] [--table]
"$HERMES_STUDIO_COCKPIT_BIN" workflow instance start <defId> --input <text|@file|stdin> [--cwd <path>] [--backend <id>] [--model <id>] [--mode <id>] [--config id=value]… [--attachment <json|@file>]…
"$HERMES_STUDIO_COCKPIT_BIN" workflow instance show <instanceId> [--node <nodeId>]
"$HERMES_STUDIO_COCKPIT_BIN" workflow instance watch <instanceId> [--interval <ms>] [--timeout <ms>]
"$HERMES_STUDIO_COCKPIT_BIN" workflow instance continue <instanceId>
"$HERMES_STUDIO_COCKPIT_BIN" workflow instance cancel <instanceId>

"$HERMES_STUDIO_COCKPIT_BIN" workflow node show <instanceId> <nodeId>
"$HERMES_STUDIO_COCKPIT_BIN" workflow node chat <instanceId> <nodeId> <text|stdin>
"$HERMES_STUDIO_COCKPIT_BIN" workflow node transcript <instanceId> [--tail N]
"$HERMES_STUDIO_COCKPIT_BIN" workflow node approve <instanceId> <nodeId> [--comment <text>] [--decision-id <id>]
"$HERMES_STUDIO_COCKPIT_BIN" workflow node reject <instanceId> <nodeId> [--reason <text>] [--mode rerun|terminate] [--decision-id <id>]
```

Rules:

1. **`template params` before `instance start`.** It is the launch contract: required fields,
   defaults, node list, available backends, and exact approve/reject shapes.
2. **`start` returns early.** The engine drives nodes asynchronously. Use `instance show` for a
   snapshot or `instance watch` to wait for a terminal state or approval gate.
3. **An approval gate is a hard stop.** `awaiting_gate` must be resolved with `node approve` or
   `node reject`; `instance continue` is refused with `gate_bypass`. Reject defaults to
   `--mode rerun` (reason goes back into that node); `--mode terminate` ends the instance as
   `rejected`.
4. **Generate `--decision-id` before the first call.** If the call times out, replay the same
   value; a fresh key on an already-decided node returns `not_awaiting_gate`.
5. **`node chat` is append-only.** It adds to `chat[]` but never changes `output`. Use
   `node transcript` for the raw shared-session replay.
6. **Statuses come from the server's `labels`**, not a local copy; `--table` renders them.

The operator can run the same commands from a shell with `HERMES_STUDIO_DATA` and
`HERMES_STUDIO_PORT` pointed at the cockpit; the CLI authenticates with `<data>/auth.token`.
Stable errors include `instance_not_found`, `not_awaiting_gate`, `gate_bypass`,
`already_running`, `already_completed`, `builtin_def`.

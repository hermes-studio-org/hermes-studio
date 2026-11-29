## Highlights

- The Agent工作流 CLI is here: create templates, start instances, inspect DAG nodes, and resolve human gates from a terminal or a script — with the same parameters and state semantics as the web panel.
- A running instance is observable instead of opaque: `instance show` snapshots it, `instance watch` follows it to completion or to the approval gate, and every state transition is reported as it happens.
- Human decisions are first-class and safe to automate: `node approve` / `node reject` carry a generated idempotency key, and an outstanding approval can never be skipped by `instance continue`.

## Changes

- Added the `workflow` noun with three levels and sixteen verbs: `template list|show|params|create|delete`, `instance list|start|show|watch|continue|cancel`, and `node show|chat|transcript|approve|reject`. It sits alongside `session` in `hermes-studio`, is listed in `--help`, and is described in `capabilities`.
- `workflow template params <defId>` is the machine-readable launch contract: the eight web-panel start fields (`defId`, `input`, `cwd`, `backend`, `model`, `mode`, `config`, `attachment`) with defaults, the template's nodes and edges, available backends, the exact gate-decision command shapes, and the status labels. An agent no longer has to read source to start an instance.
- Added a `/api/cockpit/workflow/*` REST data plane that wraps the **same** `WorkflowEngine` the browser drives over WebSocket. The web panel keeps its WS path; the CLI uses REST; both read the same shared view types and status labels, so there is no second state machine to drift.
- Moved the three status-label maps (instance, node, judge verdict) out of the web panel into the shared package. The panel imports them and the CLI receives them from the server in `capabilities`, `params` and every list/show response.
- Engine errors map to stable codes for scripting (`instance_not_found`, `node_not_found`, `def_not_found`, `not_awaiting_gate`, `gate_bypass`, `already_running`, `already_completed`, `builtin_def`, `bad_def`, `workflow_error`). Failures exit non-zero with the code and the human explanation in the JSON envelope.
- `instance watch` polls to a terminal state or an approval gate, prints each transition, names the node awaiting a decision, and exits non-zero with a snapshot on timeout. `start` returns immediately with the new instance; the engine drives nodes asynchronously.
- `node chat` appends to the node's chat window without overwriting its output; `node transcript` replays the shared instance session. Rejecting with `--mode rerun` feeds the reason back into that node; `--mode terminate` ends the instance as rejected and skips downstream nodes.

## Notes

- **No new fork build**: the integration build pin is unchanged at `studio/v0.23.0/merge-20261130-0022` (base Hermes `v0.23.0`) from 0.30.1. The fork's previously reported waiter blocker is a separate, undecided matter and is untouched here.
- This release changes the server, shared types, the web panel and the CLI. **It needs a `:8788` restart to take effect** (see Upgrading). No gateway restart is needed for this CLI feature.
- Verification: CLI E2E 61/61, existing WS E2E 33/33, engine QA 46/46, typecheck/lint/build green; two independent review rounds passed before tagging.
- Install: `npx hermes-studio@0.31.0` / `npm i -g hermes-studio@0.31.0`.
- Full changelog: https://github.com/hermes-studio-org/hermes-studio/compare/v0.30.1...v0.31.0

## Upgrading

This release changes server-side routes and the shared package. Restarting `:8788` is required; in-flight turns are interrupted and then resume automatically.

- Promote the cockpit to `v0.31.0` (restarts `:8788`). Finish or save any turn you care about before the restart.
- After restarting, hard-refresh the browser (Cmd+Shift+R) to pick up the new front-end asset.
- The new Agent工作流 CLI verbs are available immediately in a fresh terminal via `hermes-studio workflow`. Run `hermes-studio workflow` for the command list, or `hermes-studio workflow template params <defId>` before starting an instance.

---

发布回读（内部记录，不进入 Release 页面）：待发版后补。

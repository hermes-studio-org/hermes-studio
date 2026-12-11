## Highlights

- Keep the model, effort and context window picked at session start — they no longer vanish silently.
- Read the answer inside a 完成回推 instead of opening the target session: it is carried in the notice and drawn as a folding card.
- See which release a cockpit is running, in Settings.
- List the sessions you put away with `session list --archived`.

## Fixes

- Fixed: a new session could report `revision_conflict` and quietly drop the model chosen on the start page. The refusal comes from the Hermes gateway's compare-and-swap write, which the cockpit raced with its own startup writes. Studio now retries those writes on a fence refusal, announces `ready` only after them, and answers a human-readable message (plus a server log line) when a write really cannot land.
- Fixed: a `完成回推` card on a phone clipped the status and duration out of the header line; it now wraps to two lines.

## Changes

- A `完成回推` now carries the answer: the last agent text of the finished turn (5000 characters by default, adjustable with `HERMES_STUDIO_REPLY_BODY_MAX`), marked when truncated. Folded, the card shows which session reported, what happened and how long it took; unfolded it shows the text and, when given, the completion criterion.
- `session send --done-when "<criterion>"` states what the job will be judged by. It travels with the prompt and comes back on the receipt, so the card can show it.
- Settings › 账号与安全 ends with a read-only line naming the release, the short commit and the served asset — `0.45.9 (dev)` when the instance runs the development tree.
- `GET /api/version` now reports `version` alongside `asset`, `dev` and `commit`.
- `session list --archived` lists only the sessions put away; `--all` still includes them, and passing both is refused rather than guessed. Archived rows are drawn with `▩` in `--table`.

## Notes

Install: `npx hermes-studio@0.45.9` or `npm i -g hermes-studio@0.45.9`.

This release has no new fork build: the pin stays `studio/v1.0.0/merge-20261211-2359`, the Hermes 1.0 integration build shipped in 0.45.8.

Archiving is not deleting. An archived session keeps its transcript and its row, disappears from the default rail and from `session list`, and comes back with `session unarchive <id>`; only `session delete` purges anything, and only once the session is cold.

Full changelog: https://github.com/hermes-studio-org/hermes-studio/compare/v0.45.8...v0.45.9

---

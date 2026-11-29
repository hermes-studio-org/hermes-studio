## Fixes

- The published fork pin now names the build actually running on the Hermes gateway. The docs named `studio/v0.23.0/merge-20261124-1432`, but the gateway had been running `99d5201214` (surface_v1 injection) since 0.27.5 — a commit that was never tagged. Anyone reinstalling from the pin would have rolled the gateway back and lost surface_v1 (dispatch/completion/voice turns would be rejected with `SURFACE_UNSUPPORTED`).
- No runtime code changed in this release. It only retags that already-running fork commit and updates the four installation documents; the cockpit and gateway processes are unchanged.

## Notes

- Fork build: `studio/v0.23.0/merge-20261129-2141` on `LiangYang666/hermes-agent` (base Hermes `v0.23.0`). This tag names commit `99d5201214` — `fix(surface): keep Studio metadata out of durable user rows`. It replaces the previous pin `studio/v0.23.0/merge-20261124-1432`; relative to that build it adds the gateway-side surface_v1 admission (Studio metadata travels on the `api_content` sidecar and is kept out of durable user rows, so rejected/completion turns leave no operator metadata in the transcript). See the [fork Release](https://github.com/LiangYang666/hermes-agent/releases/tag/studio/v0.23.0/merge-20261129-2141).
- This is a documentation-only patch: no `packages/*` code changed, so no `:8788` restart or gateway restart is required — the gateway already runs the tagged build.
- Install: `npx hermes-studio@0.29.2` / `npm i -g hermes-studio@0.29.2`.
- Full changelog: https://github.com/hermes-studio-org/hermes-studio/compare/v0.29.1...v0.29.2

---

发布回读（内部记录，不进入 Release 页面）：

- （待发布后填写）

## Fixes

- Main Bot is now a pinned control directly above New Session, outside the scrolling session list. It stays in place while the session list scrolls and is visually separated from the global-view buttons and the dashed New Session button by its own tinted, solid-bordered container.
- The 「常驻总控」 hint sits inline on the Main Bot row, to the right of its name, on the same line. It adds no row height and is hidden in the compact rail and phone drawer where width/height are scarce.
- Searching no longer shows 「创建 Main Bot」 when a Main Bot already exists but does not match the query; the pinned block is hidden instead of falling through to the create action.
- The compact rail now hides the workspace/tag switch chips so nothing bleeds past the 60px strip; the Main Bot star remains visible as the compact standing entry.

## Notes

- No new Hermes fork build in this release. The Studio build pin remains `studio/v1.0.1/merge-20261212-1105`.
- Verified on the dev instance at `:8901`: scrolling the session list by 160px left the pinned Main Bot, New Session and search box at identical coordinates while list rows moved by exactly 160px; wide-expanded, compact and phone-drawer postures were each checked in a real browser.
- The live instance has not been promoted as part of this release and remains on v0.46.0. Promote is a separate operator-authorized step.
- Install with `npx hermes-studio@0.46.3` or `npm i -g hermes-studio@0.46.3`.
- Full changelog: https://github.com/hermes-studio-org/hermes-studio/compare/v0.46.2...v0.46.3

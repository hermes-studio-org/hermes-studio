## Highlights

- The caption view's small face is now horizontally centred at the top of the screen, while the caption and settings buttons stay in the top-right corner.
- A new **face size** setting scales that face from 100% to 200%. 100% is the minimum and matches the caption button; the stage view's large face is unaffected.

## Fixes

本版修正字幕小表情的位置：从「字幕开关按钮左侧」改为「画面上方水平居中」。同时保留尺寸与字幕按钮一致的最小档。

- Correct the placement introduced in the previous release. The face is absolutely positioned at the horizontal centre of the call view and does not occupy layout space.
- Keep the caption and settings buttons stationary when the face is switched off or on, or when its size changes.

## Validation

验收数字：默认 100% 时桌面 38×38 / 手机 42×42，水平居中；150% 时手机 63×63，200% 时手机 84×84，始终居中；点击区不重叠，开关切换前后按钮 x 坐标不变。

- Real browser, mobile 390×844: default face 42×42, caption button 42×42, face centre x 195 = view centre x 195; 150% face 63×63; 200% face 84×84; clickable areas do not overlap; caption button x remains 284 and settings button x remains 334 across toggling.
- Real browser, desktop 1280×800: default face 38×38, caption button 38×38, face centre x 640 = view centre x 640; no overlap.
- `call-caption-face` 20/20; removing the size variable turns the two size assertions red (18 passed / 2 failed); `call-tail-edit` 38/38; `voice-smoke` 84/84; typecheck and build succeed.

## Upgrading

本版需要重启 :8788 才生效。 Applying this release to a running instance requires a restart of `:8788`. Publishing this release does not itself restart a running instance; in-flight call slots will be interrupted and resume afterwards when the operator restarts the service.

## Notes

- Installation: `npx hermes-studio@0.45.3` · `npm i -g hermes-studio@0.45.3`.
- Fork build: this release contains no new fork build. It pins `studio/v0.23.0/merge-20261206-1338`, unchanged from the previous release.
- Full changelog: https://github.com/hermes-studio-org/hermes-studio/compare/v0.45.2...v0.45.3

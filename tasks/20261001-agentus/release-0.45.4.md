## Fixes

- Keep the caption face's top edge fixed while it is enlarged. The extra height now pushes the transcript panel and the unsent-message bar downward, so the enlarged face never covers the stage/ interruption controls.
- Preserve the caption and settings buttons' positions across toggling and resizing.

## Validation

验收数字：小脸顶边固定在 y=14；100% 时脸 `14→56`、字幕面板顶 y=64；150% 时脸 `14→77`、面板顶 y=85；200% 时脸 `14→98`、面板顶 y=106；每档都留有 8px 间距。桌面 100%：脸 `14→52`、面板顶 y=60。

- Real browser, mobile 390×844: face stays horizontally centred at x=195 (view centre 195) at every size; clickable areas do not overlap; caption button x remains 284 and settings button x remains 334 across toggling and resizing.
- `call-caption-face` 21/21; removing the downward-reserve rule turns the two enlarged-size assertions red (19 passed / 2 failed); `call-tail-edit` 38/38; `voice-smoke` 84/84; typecheck and build succeed.

## Upgrading

本版需要重启 :8788 才生效。 Applying this release to a running instance requires a restart of `:8788`. Publishing this release does not itself restart a running instance; in-flight call slots will be interrupted and resume afterwards when the operator restarts the service.

## Notes

- Installation: `npx hermes-studio@0.45.4` · `npm i -g hermes-studio@0.45.4`.
- Fork build: this release contains no new fork build. It pins `studio/v0.23.0/merge-20261206-1338`, unchanged from the previous release.
- Full changelog: https://github.com/hermes-studio-org/hermes-studio/compare/v0.45.3...v0.45.4

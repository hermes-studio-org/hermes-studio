## Fixes
- Correct the low-contrast selected item in the light-theme 「工作空间 / 标签」 group switch. The selected chip previously used the accent fill token as its foreground and measured 1.81:1 against the tinted background; it now measures 4.85–4.92:1 in the browser, clearing the WCAG AA 4.5:1 requirement.
- Use the theme's text token for every accent-coloured text and icon foreground throughout `theme.css`. Fills, borders and shadows continue to use the accent fill token.
- Apply the same correction to the selected stage chip in the session menu, which is rendered in a portal and was outside the original sweep's coverage.
- Derive two tint-aware accent text tokens from each palette — one for the panel-backed session-menu chip and one for the raised-surface rail chip — so custom accents and light/dark switches recompute readable values. Hand-derived CSS defaults cover first paint and cleared-accent fallback.
- Harden the contrast sweep to composite all alpha layers (including `color(srgb r g b / a)`), measure both selected chips on their real tinted surfaces, and assert the matching token and a 4.8:1 floor. Reverting any chip to the fill token now fails the sweep explicitly.

## Notes
- Install: `npx hermes-studio@0.42.1` · `npm i -g hermes-studio@0.42.1`.
- No new Hermes fork build in this release; the integration build remains pinned to `studio/v0.23.0/merge-20261201-1913`.
- An already-running cockpit needs a promote to pick up the new bundle. Because the root package version changes, that promote restarts `:8788` and briefly interrupts running slots; this release itself does not promote or restart anything.
- `rail-breakpoints` still reports one pre-existing narrow-layout overflow guard; its failure is byte-for-byte identical on v0.42.0 and v0.42.1.
- Full changelog: https://github.com/hermes-studio-org/hermes-studio/compare/v0.42.0...v0.42.1

---

# White-label branding

The product name, tagline, theme colour and icons are a **display layer**, read once at boot from
one small JSON file. Change the file and restart the server — no rebuild, no reinstall. Everything
that a script, an agent or an existing install depends on (the CLI name, env prefixes, cookies,
localStorage keys, the sqlite file, the data directory, the cockpit identity dir, plugin/skill ids,
the deep-link scheme, the Android application id) is a **contract** and does not follow the brand.

## Where the brand lives

Resolution order (first hit wins):

1. `HERMES_STUDIO_BRAND=/path/to/brand.json`
2. `<DATA_DIR>/brand.json` (default `~/.hermes-studio/brand.json` — travels with the data dir, so
   `npm i -g` cannot overwrite it)
3. built-in defaults → every surface is served exactly as built, byte for byte

`HERMES_STUDIO_TITLE` still works as a shorthand for `name` and wins over `brand.json`'s `name`
(when the brand file names no `shortName`, `shortName` follows the title too).

## `brand.json`

```json
{
  "name": "Acme Studio",
  "shortName": "Acme",
  "description": "Acme's cockpit for ACP coding agents.",
  "tagline": "ship it on time",
  "themeColor": "#123456",
  "icons": { "dir": "/abs/path/to/icons" }
}
```

- Every field is optional; each falls back to its built-in default independently.
- `shortName` defaults to `name`; `themeColor` must be a hex colour (`#rgb` … `#rrggbbaa`).
- `icons` may be `{ "dir": "…" }` (relative paths resolve against the brand file's directory) or a
  string path; omitted → `<DATA_DIR>/brand/icons`.
- An unreadable or invalid `brand.json` is ignored (defaults apply) — a broken brand must not stop
  the server from booting.

## What follows the brand

| Surface | What changes |
|---|---|
| Page tab `<title>`, theme-colour meta, `window.__STUDIO_BRAND__` | `name`, `themeColor`, the full record for the SPA |
| PWA manifest | `name` / `short_name` / `description` / `theme_color`; icon urls gain `?v=<version>` |
| Icons | `/icons/<file>` answers from the brand icons dir first, then the build |
| Service worker | `SHELL` cache name carries the brand version, push fallback titles use the brand name — swap an icon and the next boot installs a fresh shell cache |
| Login card, sidebar, empty state, taglines, settings copy | `name` / `tagline` |
| Notification titles (probe, running, error) | `<name> · 运行中`, `<name> 报错` |
| `/notify` page title, 401 body, HTTP Basic realm | `name` |
| CLI `--help` description sentence | `<brand name>: …` (the `hermes-studio` command name never changes) |
| Startup log, `--where`, `GET /api/brand`, `/healthz` | a brand line/field with name and source |

Agent-facing text (Main Bot `AGENTS.md`, the cockpit skill, plan tool descriptions) stays on the
neutral word **Studio**; the brand appears in the UI and notifications, never inside a command,
path or variable. `GET /api/brand` is public (display metadata only, no paths).

## Icons

Drop files into `<DATA_DIR>/brand/icons/` (or the directory named by `icons.dir`) using the built-in
file names:

`hermes-studio-icon.svg`, `hermes-studio-mark.svg`, `hermes-studio-mark-inverse.svg`,
`icon-192.png`, `icon-512.png`, `icon-maskable-512.png`, `apple-touch-icon-180.png`, `favicon.ico`

Any file present wins for that URL; missing files fall back to the built-in art. Provide both mark
variants (light/dark backgrounds — `BrandMark` uses `-inverse` on dark surfaces). Overridden icons
are served `no-cache`, and manifest icon urls carry `?v=<version>`.

Phones that already installed the PWA keep the old icon/label until the app is removed and added to
the home screen again (an OS limitation, Safari most stubborn).

## Contract list (never derived from the brand)

`hermes-studio` CLI/bin name · `HERMES_STUDIO_*` / `STUDIO_COCKPIT_*` env prefixes · cookie
`hermes_studio_session` · localStorage keys `hermes-studio.*` · sqlite file `hermes-studio.sqlite` ·
data dir default `~/.hermes-studio` · identity dir `~/.hermes-studio/cockpit` + wrapper
`~/.hermes-studio/bin/hermes-studio` · plugin/skill id `hermes-studio-cockpit` · MCP server
`studio-plan` · deep link `hermes-studio://` · `[hermes-studio]` log prefixes · Android
`applicationId` and notification channels · the APK route `/hermes-studio-companion.apk` (the old
`/agentus-companion.apk` stays an alias).

## Vendor checklist

- Keep `LICENSE` and `NOTICE` (and the attribution they carry) — white-labeling changes the product
  display name, not the licence terms.
- Remove `HERMES_STUDIO_TITLE` when setting a brand file, or keep it only if you want it to override
  `name`.
- `brand.json` and `brand/icons/` live in `<DATA_DIR>` (or anywhere `HERMES_STUDIO_BRAND` points) —
  never inside the package directory, which an upgrade replaces.
- After a restart, check `hermes-studio --where` (brand line), `GET /healthz` (`brand`) and
  `GET /api/brand`; `npm run brand-sweep` is the automated regression for the whole display layer.

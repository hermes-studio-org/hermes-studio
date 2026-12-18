# 白标（产品名 / 图标可自定义）

产品名、标语、主题色和图标属于**展示层**，启动时从一个很小的 JSON 文件读一次：改文件、重启服务即生效，不重建、不重装。脚本 / agent / 老安装依赖的**契约层**（CLI 名、env 前缀、cookie、localStorage 键、sqlite 文件名、数据目录、cockpit 身份目录、插件与 skill id、deep link scheme、Android applicationId）冻结，不随品牌变。

## brand 配置在哪

解析顺序（先命中先用）：

1. `HERMES_STUDIO_BRAND=/path/to/brand.json`
2. `<DATA_DIR>/brand.json`（默认 `~/.hermes-studio/brand.json`，随数据目录走，`npm i -g` 覆盖不到）
3. 内置默认值 → 所有表面与构建产物逐字节一致

`HERMES_STUDIO_TITLE` 继续作为 `name` 的简写，显式设置时**优先于** `brand.json` 的 `name`（品牌文件没写 `shortName` 时它也顺带决定 `shortName`）。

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

- 字段都可省略，缺哪个回落哪个默认值；`shortName` 默认等于 `name`；`themeColor` 须是十六进制颜色（`#rgb`…`#rrggbbaa`）。
- `icons` 可写 `{ "dir": "…" }`（相对路径按 brand.json 所在目录解析）或字符串；不写 = `<DATA_DIR>/brand/icons`。
- 文件读不了 / JSON 坏了会被忽略（按默认品牌启动），坏配置不能把服务弄起不来。

## 哪些表面跟品牌走

| 表面 | 变化 |
|---|---|
| tag 页 `<title>`、theme-color meta、`window.__STUDIO_BRAND__` | `name`、`themeColor` 与整份展示记录 |
| PWA manifest | `name` / `short_name` / `description` / `theme_color`；图标 url 带 `?v=<version>` |
| 图标 | `/icons/<file>` 先答品牌图标目录，缺的回落到构建产物 |
| Service Worker | `SHELL` 缓存名带品牌版本，push 回退标题用品牌名 —— 换图标后下次启动就是新壳缓存 |
| 登录页、侧栏、空态、tagline、设置页文案 | `name` / `tagline` |
| 通知标题（探针 / 运行中 / 报错） | `<name> · 运行中`、`<name> 报错` |
| `/notify` 页标题、401 文案、HTTP Basic realm | `name` |
| CLI `--help` 描述句 | `<品牌名>: …`（`hermes-studio` 命令名永不变） |
| 启动日志、`--where`、`GET /api/brand`、`/healthz` | 各带品牌名/来源 |

agent 面文本（Main Bot `AGENTS.md`、cockpit skill、plan 工具描述）保持中性称呼 **Studio**；品牌只进 UI/通知，绝不进命令、路径、变量。`GET /api/brand` 公开（只含展示元数据，无路径）。

## 图标

把文件放进 `<DATA_DIR>/brand/icons/`（或 `icons.dir` 指定目录），文件名沿用内置：`hermes-studio-icon.svg`、`hermes-studio-mark.svg`、`hermes-studio-mark-inverse.svg`、`icon-192.png`、`icon-512.png`、`icon-maskable-512.png`、`apple-touch-icon-180.png`、`favicon.ico`。同名文件即覆盖，缺的回落到内置；两份 mark 都要给（深色背景用 `-inverse`）。覆盖图标按 `no-cache` 发，manifest 图标 url 带 `?v=<version>`。

已经装过 PWA 的手机要**删掉主屏图标重新添加**才会换名换图标（系统限制，Safari 最犟）。

## 契约清单（不由品牌派生）

`hermes-studio` CLI/bin 名 · `HERMES_STUDIO_*` / `STUDIO_COCKPIT_*` 前缀 · cookie `hermes_studio_session` · localStorage `hermes-studio.*` · sqlite `hermes-studio.sqlite` · 数据目录默认 `~/.hermes-studio` · 身份目录 `~/.hermes-studio/cockpit` 与 wrapper `~/.hermes-studio/bin/hermes-studio` · 插件/skill id `hermes-studio-cockpit` · MCP server `studio-plan` · deep link `hermes-studio://` · `[hermes-studio]` 日志前缀 · Android `applicationId` 与通知渠道 · APK 路由 `/hermes-studio-companion.apk`（旧 `/agentus-companion.apk` 保留为别名）。

## 白标方 checklist

- 保留 `LICENSE` 与 `NOTICE`（及其署名）—— 白标只换产品展示名，不改许可条款。
- 设了 brand 文件就不要再设 `HERMES_STUDIO_TITLE`（除非有意让它覆盖 `name`）。
- `brand.json` 和 `brand/icons/` 放 `<DATA_DIR>`（或 `HERMES_STUDIO_BRAND` 指向的位置），别放包目录里——升级会覆盖。
- 重启后核对 `hermes-studio --where`（brand 行）、`GET /healthz`（`brand`）与 `GET /api/brand`；`npm run brand-sweep` 是整层展示面的自动回归。

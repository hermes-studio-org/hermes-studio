# Hermes Studio v0.49.3

| 项 | 值 |
|---|---|
| 发布类型 | patch |
| 变更范围 | 服务端（`packages/server`）、CLI（`bin/cli.mjs`）、集成构建 |
| 集成构建（fork） | `studio/hermes-1.0.3+build1/merge-20261213-1551`，基座 Hermes `v1.0.3`（`be3ead9c1f29`） |
| 记忆插件 | `LiangYang666/hindsight` @ `agentus/v1.0.1/merge-20261212-1105`（本版无变化） |
| 重启要求 | 需要（服务端与 CLI 改动；`promote` 会重启 `:8788` 并 resume 槽位） |

## 概述

本版修复驾驶舱重启后工具进程偶发拿不到会话身份的竞态，并把默认路径统一到已改名的 `worktrees/hermes-studio`。同时把集成构建推进到 Hermes `v1.0.3` 的 fork build 1，包含上游 1.0.1–1.0.3 的修复与状态字段。

## 变更

### CLI 身份文件重试

驾驶舱在进程边界之外发布 `~/.hermes-studio/cockpit/<agent-session>.json`。工具进程如果在写入落盘前读取一次，就会得到 `no_identity`，表现为重启后紧接着执行 `session send` 失败。

现在工具进程会在一个 agent turn 内最多等待 2000ms（`HERMES_STUDIO_IDENTITY_WAIT_MS` 可调，设为 0 关闭），每 200ms 重读一次；截断或字段不完整的文件视为“尚未写完”，不会当作身份使用。失败时 `no_identity` 会列出真正尝试过的绝对路径，并给出一行可直接粘贴执行的交接命令。宿主也会在每个 turn 开始时刷新身份文件，而不是只在 spawn / resume 时写入。

### 运行时目录改名收口

`worktrees/agentus` 符号链接删除后，`scripts/dev.sh` 的默认 live 树、live 端点 / 音效 / 去重 / promote 检查脚本以及 `docs/dev` 中的命令统一指向 `worktrees/hermes-studio`。历史记录和 QA fixture 中保留 `agentus` 旧名。

### 集成构建 Hermes 1.0.3

fork 集成构建更新为 `studio/hermes-1.0.3+build1/merge-20261213-1551`，基座上游 `v1.0.3`（`be3ead9c1f29`）。相对上一构建吸收 52 个 carried commit、107 个文件、`+6847 −430`，包含上游 1.0.1–1.0.3 的改动。

## 修复

- **重启后的 `session send` 偶发 `no_identity`** —— 身份文件读取改为有界重试；半写文件重读而不是立即失败；错误文本给出真实路径与可执行的下一步。
- **live 树默认路径仍指向已删除的 `agentus` 别名** —— 默认值与文档命令改为 `hermes-studio`，避免新检出或恢复流程落到不存在的路径。

## 验证

- `scripts/qa/identity-file-retry.mjs`：14 项通过（延迟 700ms 的写入、半写文件、永不出现、普通 shell 快速失败）。
- `scripts/qa/rail-recent-sweep.mjs` 29/0、`scripts/qa/call-caption-face.mjs` 48/0、`scripts/qa/call-tail-edit.mjs` 38/0、`scripts/voice-smoke.mjs` 84/84、`scripts/qa/rail-nav-dom.mjs` 25/0、`scripts/workspace-smoke.mjs` 88/0。
- `npm run typecheck`、`npm run build`（`index-Decojlr8.js`）、`npm run lint`、`npm test`、`npm run package-smoke`：通过。
- dev 实例（`:8901`）切到 `worktrees/hermes-agent-1.0.3` 与 `~/.hermes-trials/1.0.3/venv` 后实测：新会话、带 `terminal` 工具调用的一轮对话、工具卡、落盘文件与文件面板预览；通话页完成一轮真实 Hermes 回复与字幕显示，TTS 无报错。
- ACP 直连探针：初始化返回 `surfaceV1` 与 `sessionCapabilities {fork,list,resume}`，prompt 返回 `end_turn`。

## 升级

```bash
npx hermes-studio@0.49.3
npm i -g hermes-studio@0.49.3
```

本版有服务端与 CLI 改动，`promote` 会重启 `:8788` 并 resume live 槽位；前端资源需硬刷新。发布时未执行 live 切换，live 仍停在原运行树与网关进程。

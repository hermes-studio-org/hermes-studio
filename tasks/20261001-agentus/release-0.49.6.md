# Hermes Studio v0.49.6

| 项 | 值 |
|---|---|
| 发布类型 | patch |
| 变更范围 | 技能文档（`skills/hermes-studio-cockpit`） |
| 集成构建（fork） | `studio/hermes-1.0.3+build1/merge-20261213-1551`，基座 Hermes `v1.0.3`（本版无变化） |
| Fork 仓 | `LiangYang666/hermes-agent` |
| 记忆插件 | `LiangYang666/hindsight` @ `agentus/v1.0.1/merge-20261212-1105`（本版无变化） |
| 重启要求 | 不需要重启服务端；技能在会话启动时注入，已有会话需新建会话后使用新结构 |

## 概述

驾驶舱技能 `hermes-studio-cockpit` 原本是一份 398 行的单一文档，每次会话注入都会把 CLI 全量参数、跨会话流程、错误码和纪律一起带进上下文。本版将其拆成一个 76 行的索引和五份按主题加载的参考文档；主文档只保留触发条件、功能索引、红线与判断树。

## 变更

### 技能结构拆分

主文档 `SKILL.md` 保留：

- 首次调用检查：`$HERMES_STUDIO_COCKPIT_BIN` 与 `capabilities`
- 功能索引表：会话、派活、工作流、ASR 热词、Studio 设置
- 跨会话通用红线：`delivered` 不等于已读、`target_busy` 不排队、token 不外泄、Main Bot 只指挥不改代码
- 按场景选择参考文档的判断树

参考文档按需加载：

- `references/session-cli.md`：会话查询、过滤、输出/错误码、scope
- `references/dispatch.md`：跨会话派活、完成回推、busy/cold、plan 卡
- `references/workflow.md`：工作流模板、实例、节点与人工门
- `references/voice-hotwords.md`：ASR 热词读写与冲突处理
- `references/studio-ui.md`：会话/新会话/后端默认三级审批入口，以及 Gateway 重启入口与影响范围

### Studio 设置入口补充

`studio-ui.md` 记录的是实际界面路径，不是命令推测：

- 当前会话审批：输入框右侧齿轮 → `chat settings` → `permission mode`
- 新会话审批：新建会话弹窗底部盾牌（`权限模式 — …`）
- 新会话默认审批：设置 → 智能体 → 后端 → 后端行 → `默认权限（只影响新会话）`
- Gateway 重启：设置 → 智能体 → 后端 → Hermes 行 → `重启 gateway`，二次确认；影响所有 Hermes 会话共用的 gateway

该参考只保留必要入口和影响范围，没有展开全部设置项。

## 验证

- 在 dev `:8901` 实际打开设置、后端页、会话输入框设置与新建会话弹窗，逐项核对上述入口和文案。
- Gateway 重启按钮实际打开确认框，确认框文本与参考文档一致；未执行重启。
- `HERMES_EXTERNAL_SKILLS_DIRS=<repo>/skills hermes skills list`：`hermes-studio-cockpit` 被识别为 `external / enabled`。
- 主文档中的 5 个 reference 路径全部存在。

## 升级

```bash
npx hermes-studio@0.49.6
npm i -g hermes-studio@0.49.6
```

本版只改技能文档，不涉及 Studio 服务端或前端代码，不需要重启 `:8788`。已有会话不会自动重新注入技能；新建会话使用新结构。本版未执行 live promote。

# Hermes Studio v0.49.2

| 项 | 值 |
|---|---|
| 发布类型 | patch |
| 变更范围 | 前端（`packages/web`）、服务端提示词（`packages/shared`） |
| 集成构建（fork） | `studio/v1.0.1/merge-20261212-1105`（本版无变化） |
| 记忆插件 | `LiangYang666/hindsight` @ `agentus/v1.0.1/merge-20261212-1105`（本版无变化） |
| 重启要求 | 需要（服务端提示词改动；`promote` 会重启 `:8788` 并 resume 槽位） |

## 概述

把 aora-bot 的动效层与官方 `capsule` 胶囊眼移植到现有 47 态表情，表情不再只是静态笔画。通话改为每次默认字幕视图，并通过提示词要求模型逐句驱动表情标签。

## 变更

### aora 动效层

从 aora-bot 的 `motion/behaviours` 与 `states` 移植逐状态身体目标：`tilt`、`x`、`y`、`squash`。跳跃、摇晃、拖拽、受惊、落下等状态有独立动作，不再是一张静止的脸；没有专属动作的状态使用多频呼吸，避免入场后冻结。

每个状态同时持有自己的表情序列与眨眼节奏。序列以该状态的静态表情开头，保证首帧与静态渲染一致；换表情时按“进入该表情的时刻”计时，而不是按组件挂载时长。

### 官方 capsule 胶囊眼

默认渲染器改为 aora 官方的 `capsule` drawn face，使用上游原始常量：半宽 `0.9`、半长 `2.05`、中心距 `4.4`、抬高 `0.55`，长宽比 `2.28`。220px 画布实测每眼 `23×52px`、双眼中心距 `57px`，与官方比例一致。

保留两个回退入口：`?tus=aora` 使用曲线笔画，`?tus=legacy` 使用旧 capsule 画法；`canvas.dataset.renderer` 会标明当前渲染器。

### 通话默认字幕

每次新通话固定从字幕视图开始，并显示小脸表情；顶部字幕按钮只切换当前这次通话，不再把关闭状态写回服务端。挂断后重新进入，仍然回到字幕模式。

### 逐句表情标签

通话提示词把 `[emo:x]` 从“想表达时可以加”改为硬性格式要求：每一句句首必须写标签，主动、频繁地换表情，同一个值最多连续两句，不能一直挂着 `neutral`。标签仍由前端从朗读文本中剥离，不会显示或念出。

规范值共 40 个，覆盖 47 个表情状态；其余 9 个状态通过别名共用规范值。

### 字幕舞台底部光晕

字幕舞台背景的底部白色光晕由 `14%` 提高到 `20%`，上半部保持透明，改善深色背景下的层次。

## 修复

- **capsule 眼睛柔光** —— 官方 capsule 是单层实心特征，旧实现额外加了 `shadowBlur` 白色雾光。现已移除，保留曲线笔画与 legacy 分支原有光效。
- **纯圆点眼睛过小** —— `?tus=aora` 的纯圆点族增加 `aoraDotBoost`，只放大 `dot`、`dotWide`、`dotLook` 等圆点，`arch`、`cross`、`sad`、`star` 不变。

## 验证

- `scripts/qa/aora-motion.mts` 111 项：47 态身体目标有限值、squash 范围、跳跃/摇晃/拖拽/落下等动作、表情序列与眨眼节奏。
- `scripts/qa/aora-capsule.mts` 23 项：官方常量、47 态覆盖、笑/泪/怒/闭/叉/星、眨眼不对称、capsule 无柔光。
- `scripts/qa/aora-strokes.mts` 31 项：47 态静态签名、纯圆点放大、`[emo:thinking]` 到达 `focus`。
- `scripts/qa/tus-mood.mts` 167 项、`scripts/qa/call-caption-face.mjs` 48 项、`scripts/qa/voice-mode-sweep.mts` 44 项：全绿。
- `npm run typecheck`、`npm run build`（`index-Decojlr8.js`）、`npm run package-smoke`：通过。

## 升级

```bash
npx hermes-studio@0.49.2
npm i -g hermes-studio@0.49.2
```

本版有服务端提示词改动，`promote` 会重启 `:8788` 并 resume 所有 live 槽位；前端资源需硬刷新。发布前 live 停在预发布 commit `432502e`（版本号仍为 `0.49.1`）。

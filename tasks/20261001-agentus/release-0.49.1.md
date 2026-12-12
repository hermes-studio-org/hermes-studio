# Agentus v0.49.1

| 项 | 值 |
|---|---|
| 发布类型 | patch |
| 变更范围 | 前端（`packages/web`） |
| 集成构建（fork） | `studio/v1.0.1/merge-20261212-1105`（本版无变化） |
| 记忆插件 | `LiangYang666/hindsight` @ `agentus/v1.0.1/merge-20261212-1105`（本版无变化） |
| 重启要求 | 需要（`promote` 会重启 `:8788`；服务端源码无改动） |

## 概述

修正 aora 表情集中后期状态共用 `dot` 导致字幕小脸上看不出变化的问题。47 个状态继续使用 aora 原生笔画，但后期状态改为不同的曲线、眯眼线、异形点、叉与星，并按 39px 字幕尺寸重新核对可见性。

## 变更

### 后期表情状态可辨

`uploading`、`sending`、`receiving`、`messaging`、`spawning`、`composing`、`dragging`、`proud`、`alerting`、`notifying` 等状态此前共用 `dot` 或同一族上弯弧，在 39px 通话字幕上读成同一张脸。现在每个状态使用不同的原生笔画族，并分别设置尺寸与倾斜角；静态签名保持唯一。

在 39px 画布上逐个测量亮像素，后期 24 个状态均有可见笔画，最少 17 个亮像素，最多 89 个，不再出现空白脸。

### 原生宽扁状态保持原样

`calm`、`focus`、`strive`、`sleep`、`scan`、`drowsy` 的宽扁比例来自 aora 的设计语义，本版不改变。

## 修复

- **`[emo:thinking]` 落到 `focus`** —— 旧 Grok 别名曾把它指向 `sad`，思考中的表情会读成难过。现在与 aora 的 `thinking` 语义一致。

## 验证

- `scripts/qa/aora-strokes.mts` 28 项：47 态静态签名唯一、每个状态都有原生笔画、后期 13 态不再塌成点脸、`[emo:thinking]` 到达 `focus`。
- `scripts/qa/tus-mood.mts` 167 项、`scripts/qa/call-caption-face.mjs` 46 项：全绿。
- `npm run typecheck`、`npm run build`（`index-H4I1mjZQ.js`）、`package-smoke`：通过。
- 39px 画布逐状态亮像素统计：后期 24 态均有可见笔画，无空白脸。

## 升级

```bash
npx hermes-studio@0.49.1
npm i -g hermes-studio@0.49.1
```

`promote` 会重启 `:8788` 并 resume 所有 live 槽位；浏览器需要硬刷新以加载新前端资源。发布前 live 停在 `0.49.0 / 433e625`。

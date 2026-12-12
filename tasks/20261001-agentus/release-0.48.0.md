# Hermes Studio v0.48.0

| 项 | 值 |
|---|---|
| 发布类型 | minor |
| 变更范围 | 前端（`packages/web`）、服务端（`packages/server`） |
| 集成构建（fork） | `studio/v1.0.1/merge-20261212-1105`（本版无变化） |
| 重启要求 | 既有实例若要生效需重启服务端；本版未 promote，live 未改动 |
| 版本基线 | v0.47.1 |

## 概述

本版修正通话静音后已转文字消失的问题，补正「恢复默认」不恢复字幕开关的行为，并新增可持久化的字幕表情名标签。字幕开关仍按操作者选择保留，本版不改变其默认值。

## 变更

### 静音只停采集，不抹掉已转文字

静音时调用 `dictation.stop()` 之前，把识别器当前持有的文字快照到字幕面板的显示历史；解除静音仍按原语义调用 `dictation.start()` 重建识别器活跃缓冲，因此历史文字不回灌、不参与自动发送，也不会被重复投递。字幕视图显示为用户气泡，舞台视图继续显示在原有听写行；一轮真正结束或句子已经发出时才清空这段临时文字。

判据：`call-sweep` 中「静音时文字仍在」「解除静音后文字仍在」「解除静音不重发」三条同时成立；服务端 prompt 帧数保持 `1 → 1`。

### 恢复默认补正字幕开关

「恢复默认」由 `applyCfg({ ...CALL_DEFAULT, caption: cfg.caption })` 改为 `applyCfg(CALL_DEFAULT)`。此前刻意排除 caption 的行为让已经关掉字幕的操作者点了恢复默认也回不到默认；现在字幕、字幕表情、表情名和表情大小一并回到出厂值。跨设备记忆策略不变：字幕开关仍写入服务端 `call` 设置，默认仍是开启。

### 字幕表情名标签

字幕模式左上角增加纯文字表情名，默认关闭，从通话设置面板的「字幕里显示表情名」开关打开。开关写入服务端 `call` 设置，不新增 localStorage key；标签与字幕小脸读同一路表情状态，随每句表情实时变化。样式为小号、低对比、绝对定位，不进入字幕头 flex 布局，不遮挡人脸、字幕正文或顶部按钮。

中文名只取自代码已有的 20 个表情 id：

| id | 中文名 | id | 中文名 |
|---|---|---|---|
| `idle` | 待机 | `talking` | 说话 |
| `loading` | 加载 | `sleep` | 睡着 |
| `lookLeft` | 向左看 | `lookRight` | 向右看 |
| `scan` | 扫视 | `strive` | 较劲 |
| `focus` | 专注 | `drowsy` | 困倦 |
| `happy` | 开心 | `sad` | 难过 |
| `surprise` | 惊讶 | `curious` | 好奇 |
| `wink` | 眨眼 | `error` | 出错 |
| `working` | 工具中 | `asking` | 等授权 |
| `calm` | 平静 | `confused` | 困惑 |

## 验证

- `scripts/qa/call-sweep.mjs`：117 passed / 16 failed。新增的三条静音断言全部通过；16 条失败与本轮改动前基线同名同数，均属既有环境/夹具问题。
- `scripts/qa/call-caption-face.mjs`：46 passed / 0 failed。覆盖默认关闭、设置开关、实时中文名、左上角几何、390px 窄屏不挤压、刷新持久化、恢复默认复位字幕与表情名。
- `scripts/qa/call-per-sentence-emo.mjs`：6 passed / 0 failed。逐句表情 happy → sad → calm 时标签依次显示 开心 → 难过 → 平静。
- `scripts/qa/tus-mood.mts`：166 passed / 0 failed。20 个表情 id 与中文名逐一对齐，无遗漏或多造。
- `npm run typecheck` / `npm run build` / `npm run lint` / `npm run test`：全绿；构建产物 `index-C1RCWP13.js`，bundle integrity PASS。
- dev `:8901` 真浏览器目视复核：截图 `tasks/20261001-agentus/screens/call-mood-label-dev-wide.png` 与 `call-mood-label-dev-phone.png`，确认标签在左上角、低对比、不遮挡人脸/字幕、窄屏无溢出。

## 升级

```bash
npx hermes-studio@0.48.0          # 直接运行
npm i -g hermes-studio@0.48.0     # 或全局安装
```

本版未 promote，`:8788`、网关与 live 数据未改动。既有实例如需新行为，需按既有流程重启服务端并刷新前端产物。

## 边界

- 本版没有新的 Hermes fork 构建，集成构建 pin 仍为 `studio/v1.0.1/merge-20261212-1105`。
- 字幕默认值仍为开启，跨设备记忆策略未改变。
- 完整变更：https://github.com/hermes-studio-org/hermes-studio/compare/v0.47.1...v0.48.0

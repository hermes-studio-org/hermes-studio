# Agentus v0.44.0

| 项 | 值 |
|---|---|
| 发布类型 | minor |
| 变更范围 | 前端（`packages/web`）/ 服务端（`packages/server`）/ 共享类型（`packages/shared`） |
| 集成构建（fork） | `studio/v0.23.0/merge-20261206-1338`（本版无变化） |
| 重启要求 | 需要（新增服务端路由） |

## 概述

本版新增「记忆」页：以日历点阵呈现 Hindsight 长期记忆的累积量与节奏，点开某一天可读当天条目。服务端新增两条只读代理，Hindsight 的地址、端口与 key 不进入浏览器，也不新建任何表或写入任何数据。

## 变更

### 记忆日历

左侧 rail 新增「记忆」入口，与拓扑、工作流、定时任务同级。页面顶部给出总数、本周新增与已失效数；主体按 7 / 30 / 90 天窗口画日历，一天一格。

- 格内最多九点，按当天条数做 0.4 次幂缩放；线性刻度会把小日子压成零点，重尾分布下看不出节奏。
- 三类记忆用形状与颜色双重区分：world 为圆、experience 为圆角方、observation 为菱形，不单靠色相。
- 当天全部失效画空心点，部分失效整格变暗；格子带虚线轮廓。
- 月份标签挂在当月第一格，跨月的那一行不会漏标新月。
- 每格都是可聚焦按钮，可访问名含完整日期与条数；方向键在格间移动，日历为 `role="grid"` 且只有一个 Tab 停靠点。

### 条目抽屉

选中某天即在其下展开抽屉，列出文本、类型、状态、实体、标签与时间。

- 搜索作用于当天，状态可在全部 / valid / invalidated 之间切换，每页 30 条，翻页器吸附在抽屉底部。
- 换天或改筛选会先清空旧列表，慢响应不允许覆盖新选择；窗口切换同样有请求代际保护。
- 正文去掉 Hindsight 追加的 `When` / `Involving` 尾巴，这些信息已在独立字段中展示。

### 只读代理

- `GET /api/memory/overview?days=&tz=&refresh=`：逐日统计与总数，按查看者本地日切天，而非 UTC 日桶；90 天窗口在本机约 280 ms。
- `GET /api/memory/list?state=&type=&q=&tags=&entity=&from=&to=&limit=&offset=`：条目列表与分页。
- 两条路由均要求登录，返回 `cache-control: no-store`；失败时仍返回 200 与 `{available:false, code, why}`，前端据此显示原因，不画假日历。
- Hindsight 返回 200 但 JSON 形状不认识（缺 `items` 数组或数值 `total`）时判 `bad_response`，不静默当 0 条。
- 缺参数不再被 `Number(null)` 读成 0：`days` 缺省 30、`tz` 缺省服务端时区、`limit` 缺省 30。

### 召回旁证

Hindsight 的 `access_count` 从未写入且已被 migration 删除，因此本页不画「召回次数」。仅当条目文本与 Studio 最近七天记录的召回行（`kind=note`、`category=memory`）前缀匹配时，抽屉显示虚线「可能匹配召回 ×N」，并明确标注为近似。召回查询新增 `(kind, created_at)` 索引，分类过滤下推到 SQL。

## 验证

- `scripts/qa/memory-units.mts` 61 项：本地日切天、点数缩放与上限、周结构、月份标签、缺日补零、参数缺省与夹取、响应形状校验、召回匹配、`recentRecallNotes` 的 SQL 过滤顺序。
- `scripts/qa/memory-board-dom.mjs` 49 项：真进程 + stub Hindsight + CDP。覆盖点阵几何、比例点数、空心失效日、抽屉、翻页、状态过滤、搜索、390×844 无横向溢出、键盘导航、可访问名、401、上游地址不外泄、不可达与 `bad_response` 两种空态。
- 变异验红：`dotCount` 恒零 2 红；`localDayIndex` 去时区 2 红；前端丢 `state` 参数 3 红；`Number(null)` 读参 3 红；移除召回挂载 1 红。恢复后全绿。
- 回归：`topology-units` 49/49、`cron-units` 26/26、`rail-nav-dom` 25/25；`npm run typecheck` 0 错；`npm run build -w @hermes-studio/web` 通过。
- 真机数据：Hindsight `bank=hermes` 23,330 条记忆、6 条已失效；30 天概览约 150 ms，90 天约 280 ms。

## 升级

```bash
npx hermes-studio@0.44.0          # 直接运行
npm i -g hermes-studio@0.44.0     # 或全局安装
```

服务端有改动，需重启驾驶舱后新路由才可用；仅前端产物更新时硬刷新页面即可。本版未改 fork，也未改动 ACP 事件形状。

## 已知限制

- 召回次数不可得，点阵只表达累积量与节奏，不表达「被用过几次」。
- 点数是相对刻度（0.4 次幂、最多九点），精确条数见格子提示与抽屉。
- 单次概览最多 90 天；更早的数据需在抽屉中按日期直接查询。

完整对比：https://github.com/hermes-studio-org/hermes-studio/compare/v0.43.0...v0.44.0

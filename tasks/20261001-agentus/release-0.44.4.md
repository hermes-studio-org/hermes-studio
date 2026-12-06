# v0.44.4 发布说明

0.44.3 引入的「忙目标 + --reply-on-done 自动排队」是错误设计，本版整体撤回。

## 行为变更

- **忙目标恢复 409 拒收**：不带 `--interrupt` 的任意 send（含 `--reply-on-done`）一律返回
  `409 target_busy`，错误体带 `code:"target_busy"`、`queued:false`、`registered:false`；消息不投递、
  不排队、不登记，库里无任何残留行。文案指路「要现在就说请带 --interrupt，否则等这一轮结束后重发」。
- **插话仍只能显式 `--interrupt`**：cancel → 等旧回合真的停 → 起新回合，行为与 0.44.2 一字节一致。
- **排队机制全部删除**：`queueDispatch` / `#deliverQueuedDispatch` / 队列状态机与计时器 /
  `queued_dispatches` 表 / `queueId`·`position`·`eta` 字段与接口 / `--queue`·unqueue CLI 面。
  升级时执行 migration `DROP TABLE IF EXISTS queued_dispatches`，并把 0.44.3 遗留的
  `phase='queued'` 回执登记终态化为 `cancelled`，不留死表、不留永不投递的挂起登记。
- **保留 0.44.3 的假完成宽限窗**：子代理退出（`running→exited`）后 10 秒 hold 再判空闲，
  堵住完成通知注入前 0.5–4 秒空洞里的假「跑完了」回推。此修复与排队无关，本版照旧保留。

## 修复动机

公司线 issue #131 指出 0.44.3 把忙目标从 409 变成隐式排队，调用方在不知情下排队、且回执语义漂移。
操作者决定排队这条路整个不要——只保留「忙就拒收」与「显式 --interrupt 打断」两种出口。

## 验证

- 红绿 + 变异：忙分支改回隐式排队 → 拒收断言转红；去掉宽限窗 → 宽限断言转红。
- 回归：reply-on-done 40、reply-on-done-v2 32、reply-on-done-v2-restart 16、turn-reply-units 7、
  idle-grace-gap 8、composer-busy 12、session-list-paging 23 —— 与 0.44.3 基线零回归。
- dev :8901 真链路（真 CLI + mock agent）13/13。

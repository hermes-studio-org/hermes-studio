# 安装 Hermes Studio

[English](./installation.md) · [README](../README.md)

Hermes Studio 是面向「说 ACP 协议的编码 agent」的多会话 Web 驾驶舱。一个 npm 包（`hermes-studio`）跑起一个
Node 服务：它提供构建好的 React 单页应用，并按需把 agent CLI（`hermes acp` / `qodercli --acp`）
作为子进程拉起。浏览器负责驾驶会话，推理始终留在 CLI 子进程里。

## 前置条件

必须满足两条：

- **Node >= 22.5。** 存储层用的是 `node:sqlite`，它在 22.5 才落地。版本不够时 Hermes Studio 会直接拒绝
  启动，并给出明确提示。
- **PATH 上有一个 ACP agent CLI** —— `hermes acp` 或 `qodercli --acp`。这是 npm 唯一无法替你装的
  前置项。没有它，驾驶舱照样能跑、也能登录，只是没有后端可以开会话。

```bash
# 检查 agent 侧（Hermes 会自检；qoder 需要先登录）
hermes acp --check
qodercli login          # 否则 newSession 会以 -32000 失败
```

装 Node 本身很简单：

```bash
nvm install 22 && nvm use 22      # 或者
brew install node                 # 或者 https://nodejs.org/en/download
```

### 该跑哪份 Hermes

裸装的 Hermes 足够跑会话。但驾驶舱自己依赖的那几项能力**不在发布版里** —— 按会话切换的**思考深度**
（ACP `reasoning_effort`）、**跨重启 / `session/load` 存活的权限模式**、可自由填写的**上下文预算**
（带 256K/512K/768K/1M 预设）、把记忆召回 / 存记忆提示送进驾驶舱消息流的 **status 通道**，以及
**按进程指定的技能根**（`HERMES_EXTERNAL_SKILLS_DIRS` —— 驾驶舱靠它让槽位看见自己的 skill，
不往你的 `~/.hermes` 写任何东西）、**后台任务完成唤醒**（`terminal(background=true)` 的进程跑完会被
中继成一个新回合，agent 自己接着干，而不是回合就这么结束），快照里的每个进程还会带
`notifyOnComplete` —— 驾驶舱据此只显示「会唤醒会话」的那些，而不是一屏噪音、**项目 skill 的可见 / 可信任 / 可写**
（驾驶舱会告诉 agent 这个仓库有哪些项目 skill、你信任哪个层级，并能把信任层级写回配置 —— 信号走
同一条 status 通道；裸装 Hermes 遇到没信任的项目 skill 是悄悄跳过、不吭声的），以及 **DeepSeek 的 web 后端**
（`search` + `extract` 都复用
`DEEPSEEK_API_KEY` —— DeepSeek 没有单独的搜索密钥），以及 **surface_v1 注入**（派活、完成回推、通话边界都作为
`_meta.hermesStudio` 注记走 ACP 的 `api_content` 旁路，回合正文只留操作者原话；被拒和完成的回合不会把操作者
元信息写进持久 transcript）。它们在 fork
[`LiangYang666/hermes-agent`](https://github.com/LiangYang666/hermes-agent) 的 ACP 分支上，
按基座版本各有一个**集成构建的 tag**，自成命名空间：

```
studio/hermes-<上游版本>+build<N>/merge-<YYYYMMDD-HHMM>
```

用 tag 而不是分支是刻意的：同名分支（在 `yl-dev/` 下）是工作面、会被重建，而 tag 永不移动 —— 所以钉
tag。`studio/` 这个前缀也把它和上游自己的 tag（`v1.1.1`、`v1.1.1+canary.*`）分开；名字里带上游版本和
`+build<N>`，一眼能看出基座与第几个 fork 构建。旧的 `studio/vX.Y.Z/...` 把 fork 构建序号写成了像上游版本
的样子，容易混淆，已停用。`N` 是这一上游基座下的第几个 fork 构建；上游发新版本后重新从 `build1` 起算。最后一段是时间戳，可排序，所以「最新」就是一次 `sort -V`。

**当前集成构建：`studio/hermes-1.1.2+build11/merge-20270103-0042`** —— fork 上最新的那个 tag，基座 Hermes
`v1.1.2`。构建 1 把 fork 的 ACP 补丁重新落到上游 v1.1.2 基座上（65 条携带提交加 1 条对齐修正），在新的
`agent/compaction/` 结构上重做压缩修复；构建 2 补上原生 Hermes 目标栏的 ACP 侧（#186）：目标快照以
`_meta.hermes.kind="goal"` 状态帧上报（按 revision 去重，`null` 表示清除），`hermes/session_control`
扩展只转发 goal/subgoal 动作到属主的 `session.control` RPC，`goal.resume` 的下发作为隐藏续跑回合提交，
`/goal` 出现在可用命令列表里，Stop 会暂停活跃目标。它还把 prompt refresh 作为 `/refresh` 暴露到 ACP 与
gateway `slash.exec`（#181），仍然携带 HTTP API steer 的客户端自报标签（#169）、ACP 会话的后台任务快照、结算写较慢时
提前发出的完成帧，以及 ACP initialize 响应里的 `hermesStudio.surfaceV1` 能力声明；也继续携带结构化的
`statusKind` 状态帧，并对驾驶舱传来的未知 toolset 名打日志，两者都取代了旧构建里靠散文和写死名字猜测的静默行为。
构建 3 补上按模型/路由保存的推理强度默认值与显式来源（#190）：带 provider 前缀的 picker id 归一到同一
模型能力，保存的默认值按规范模型家族、provider 与端点匹配（端点未知时失败关闭），ACP 投影继承默认值与
来源、逐模型目录以及 Persistent 资格/运行时状态，账户或路由不允许时不会出现 Persistent 选项。构建 5 让会话内选定的推理档位立即生效并以会话来源上报，补齐网关快照契约的推理字段，并在网关配置事件刷新时保留推理元数据。构建 6 补上 `clarify` 的 ACP 侧：结构化问题以 `elicitation/create` 表单发出（选项、多选，以及 `_meta.hermes.timeoutS` 里的真实 clarify 截止时间）；`/btw` 经 `_hermes/btw` 扩展暴露，只读旁问不写入主对话。构建 7 让审批请求也携带 Hermes 真正执行的审批窗口（`_meta.hermes.timeoutS`，优先用 prompt 的绝对截止时间算剩余秒数）：驾驶舱据此显示真实倒计时、与 agent 同时到期，不再用客户端提前写死的短超时。
构建 8 在 Hermes `v1.1.2` 上把会话已安装的技能目录通过 ACP 上报（命令带 `_meta.hermes.kind="skill"`、来源与使用次数），选中的 `/skill` 提示词走 `command.dispatch` 真实加载技能正文（支持 `/a /b task` 堆叠）；历史回放显示 `/skill task` 而不是展开后的技能正文。
构建 9 在 Hermes `v1.1.2` 上修正原生压缩的预留语义、按任务进展/时限接线、瞬态失败的有界重试与独立连接池，以及 `_meta.hermes.compaction` 的尝试级状态字段（#192）；直连 OpenAI API 路由的原生压缩资格改为版本下限 5.6，放行整个 gpt-6 系列。
构建 10 在 Hermes `v1.1.2` 上是构建 9 的 review 修复补丁：发送侧准入闸保留历史上「未设输出上限即视为 0 预留」的语义（非原生路由上按回合暂停压缩的守卫继续有效），有界原生重试会拆包 SDK 包装的连接/超时错误，独立重试连接池保留自定义 provider 的 TLS 设置，有意的非提交不再发出可重试的压缩失败状态帧。
构建 11 在 Hermes `v1.1.2` 上补完 issue #192 的四类边界（G1–G10）：回合开始预检消费共享原生决策、检查点按真正重放的载荷计价、历史替换后重置一次性续跑闩、服务端确认的溢出保底一次强制恢复、延后等待由压缩超时推导并夹紧、状态绑定 `turnId`、`outcome`/`resultKind` 分类采纳结果、`wait_timeout` 保留新消息、降级原因带固定解释，结构化状态要求 ACP `initialize` 能力协商。它还让 `openai-api` 实时目录发现使用 credential pool 的 key，并给账户用量加入 OpenAI API 本周期消费（`kind=spend`、`source=spend_api`，CLI 支持 `--since` / `--cycle-start-day`）。
这行只为一眼看个大概，不是权威：下面的 `TAG=$(…)` 每次都会自己解析出最新，觉得这行过期就
以它为准。

构建 8 为 `hermes usage --json` 补上结构化的账户用量：Codex 快照带 `rate_limit_reset_credits` 的
重置额度，DeepSeek 从 `GET /user/balance` 读取账户余额。DeepSeek 声明 `explicit` 取数模式，目录扫描
不会轮询没有窗口的余额、也不会显示挂起的额度条；驾驶舱按需读取。

构建 9 把上下文压缩调度统一到一个策略模块（`agent/compaction_policy.py`）：turn 开始、工具返回后、
派发前、最终发送前、后台摘要准备和网关 hygiene 用同一套决策。只有当最终发出的请求真的启用了原生
Responses 压缩，且完整输入加一个站得住脚的输出预留能在有效窗口内留出安全余量时，才走原生；未知的
输出预算不再当成 0。原生不可用时，只要还有空间继续就先起异步摘要，同一段历史不会压两次；超预算、
provider 拒绝、模型切换和强制压缩仍走同步恢复。构建 9 还在网关的新会话路径上解码带 provider 前缀的
profile 默认模型（`provider:model`），线上发裸模型 id，并在 `model.default` 与 `model.provider` 矛盾时
打 WARNING。

构建 10 补上显式原生 checkpoint 恢复与真实的压缩可见性（#179）。最终发送前先跑共享策略、再走软延迟
守卫：能救的回合做一次强制压缩（或等兼容的在跑任务提交），不再被当成软延迟丢掉；软压缩延迟也不再
被结算成失败回合。普通推理放不下、但一个更小的 checkpoint 请求独立安全时，发一次以
`compaction_trigger` 结尾的 Responses 请求，校验并采纳返回的 checkpoint 后才继续，路由或模型变化即
丢弃。重叠的后台准备复用兼容工作，旧结果不会覆盖更新的上下文。状态帧新增结构化 `compaction` 对象
（`id`、`phase`、`method`、`fallbackReason`、`elapsedMs`、`adopted`、`retained`、`retryable`），原生与
本地压缩在同一个会话内状态区里同样可见。

构建 11 收紧压缩之后的下一步与等待回合的恢复（#180）。采纳原生 checkpoint 后，本回合的下一个普通请求
带的是被省略工具结果的有界表示（原文留在 transcript 里并带可恢复标记；没有归档的原文绝不省略）；同
历史重试不再跳过 fit 检查，超预算的重试会以明确的终态结束而不是被发送出去。共享准备按 durable 存储与
会话身份区分，而不是某个 writer handle；等待兼容准备（含 detached gateway 压缩任务）的回合，在同一
期限内放行后无需新输入只续跑未送出的那一步一次。状态行按 operation id 单调合并，重放或陈旧帧不会把
已完成的行回退，`resumed` 帧只有在已确认采纳时才说已采纳，不可重试或已取消的结果也不再提示重试。

Hermes v1.1.2 的构建 1 撤掉 fork 自己的压缩模块，改在上游 `agent/compaction/` 结构上重做修复（上游在
v1.1.2 重构了压缩）：真实的中止与在途摘要采纳（#165），独立的原生 checkpoint 入口并优先于正在跑的
文本 worker（#168/#182），统一的压缩决策点（#178），checkpoint 恢复与结构化压缩状态（#179），以及
checkpoint 后的有界工具结果重放、durable 准备认领、带真实输出预留的最终 fit 闸和有界 deferred
continuation（#180）。未知输出预留不再当成 0；等待中的回合在期限内至多续跑未送出的那一步一次。它还
把 `/refresh`（别名 `/refresh-prompts`）暴露到 ACP 与 gateway `slash.exec`（#181）：刷新为当前会话记录
一个 epoch，下一回合重建 system prompt 同时保留历史；`/refresh all` 仍然只限消息平台。

Hermes v1.1.2 的构建 2 把会话的原生 Hermes 目标经 ACP 上报（#186）：目标快照以
`_meta.hermes.kind="goal"` 状态帧在 attach 与每次属主 `session.control.update` 时发出，按 revision
去重、`null` 表示清除；`hermes/session_control` 扩展只转发 goal/subgoal 动作到属主的
`session.control` RPC，并把 `goal.resume` 的下发作为隐藏续跑回合提交（拉起失败会回滚到
`goal.pause`）；`/goal` 出现在可用命令列表里；ACP cancel 会暂停活跃目标，interrupt 带
`hold_queue=False`，被暂停的目标不会被队列自动拉起。

这个构建会在会话建立时通过 ACP 把工具清单（名称、描述、input schema 和 MCP server 来源）上报给驾驶舱 ——
gateway 的 `tools.schema` RPC 为用量浮层的 schema 详情提供数据。这项能力需要 gateway 加载这份构建；
正在运行的 gateway 会一直用启动时 import 的 fork 模块，直到它被重启。

这个构建还补齐了 Studio 完成唤醒的静默契约：`studio-completion` 机器回合无话可说时只回
`[SILENT]`，不会作为气泡出现在聊天里 —— marker 不会流式外泄，真实回复尾部的 marker 也会被剥掉，
操作者自己的回合不受影响。完成通知里现在明确写出这条契约，模型不会为了确认收到而多发一句。

这个构建还带「丢失回合自动结算」：重启后遗留的 `unknown` 回合不再把 CLI / 面板投递的会话卡死，
它被结算为「已中断」、会话继续；cron、automation、webhook、kanban 的行为不变。

Hermes 0.23 起，一个会话的 agent 住在那个 home 的 **gateway** 里，ACP 进程只是挂上去的 viewer ——
所以杀掉 viewer 不再等于结束回合；把两者当成同一个进程的驾驶舱，要么把会话丢在半路，要么在它还在干活时
报成已死。这份构建带上了那套生命周期，并且在 0.22 后端上行为不变（帧里有没有 `_meta.hermes`，就是
两个世界的判据）。

这份构建还同时接受改名后的 Hermes Studio cockpit key（`_meta.hermesStudio`、
`HERMES_STUDIO_SESSION_ROLE`）与旧的 Agentus 名称，因此一份 fork 构建就能在改名期间和改名之后同时服务
两代 cockpit。

先正常装好 Hermes（它的安装器会带上 Python/Node 运行时，并把 `hermes` 放进 PATH），再把那份构建
套在那个运行时上跑：

```bash
# 1. Hermes 本体：槽位要用的运行时
curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash

# 2. 最新的集成构建，按 tag 取（写全 refs/tags/：永不歧义）
TAG=$(git ls-remote --tags --refs https://github.com/LiangYang666/hermes-agent.git \
      'refs/tags/studio/hermes-*' | awk '{print $2}' | sed 's#refs/tags/##' | sort -V | tail -1)
git clone --depth=1 --branch "$TAG" https://github.com/LiangYang666/hermes-agent.git ~/Project/hermes-agent

# 3. 包一层，让驾驶舱指向这个 wrapper
mkdir -p ~/.local/bin
cat > ~/.local/bin/hermes-acp-src <<'WRAP'
#!/bin/sh
exec env PYTHONPATH="$HOME/Project/hermes-agent" hermes "$@"
WRAP
chmod +x ~/.local/bin/hermes-acp-src
HERMES_STUDIO_HERMES_CMD=~/.local/bin/hermes-acp-src npm start
```

`PYTHONPATH` 的作用是让这份 checkout **盖在**已安装的包前面，而解释器和依赖仍由装好的运行时提供 ——
所以第 1 步不能省。验证槽位实际会跑什么（就是 Hermes Studio 缺后端时提示的那条自检）：

```bash
PYTHONPATH=~/Project/hermes-agent hermes acp --check     # → Hermes ACP check OK
```

装成服务时，把 `HERMES_STUDIO_HERMES_CMD` 放进你交给服务端的环境里 —— 见「作为服务常驻」。保持默认
（`hermes`）就是一份纯安装，所以 fork 是升级项、不是必须项。

换到更新的构建只是在那棵树里 fetch + checkout（`git fetch --depth=1 origin tag <tag> && git checkout <tag>`），
不用重装；正在跑的槽位会在下次重启时用上。如果新 tag 换到了更新的上游基座（例如 Hermes `v1.0.3` →
`v1.1.2`），先更新装好的 Hermes 运行时（`hermes update` 或重跑安装脚本），让 Python 依赖匹配新基座，再切换 fork checkout。

### 从跑过 Hermes 0.22 或更早的构建升上来

0.23 把 agent 搬进了 home 的 gateway，所以已经跑过旧构建的 home，除了 checkout 新 tag 还要做两件事。
两条都幂等，都不碰你的会话记录：

```bash
hermes gateway install --force     # 服务定义必须是「这一份构建」描述的
hermes sessions adopt              # 把 home 里前 gateway 时代的会话绑定到 gateway
```

第一件的理由：装好的服务文件是「写下它的那一版构建」的快照。留着旧形状的定义，起来的 gateway 认不出
这个 home 的会话身份，于是每个槽位都拿身份错误顶回来，而不是 resume。第二件的理由：一个 home 的会话归属
随构建变化 —— 不做这一步，gateway 之前就存在的那些会话在库里还在，但不属于任何人，驾驶舱的目录会把它们
直接略掉。历史很长、压缩过很多次的话，某个旧会话始终打不开时也是重跑这一条。

收尾和全新安装同一个自检 —— `PYTHONPATH=~/Project/hermes-agent hermes acp --check` —— 然后重启驾驶舱，
让槽位按新构建重新起。

#### 可选，和上面两条无关：检索索引

0.23 还改了 `state.db` 全文索引的布局。`hermes sessions optimize-storage` 会原地重建它（external-content，
不再给每条消息存副本、不再索引工具输出），最后 VACUUM，所以跑得久一点的 home 能收回这个文件很大一块。
它不改任何 transcript，可以中断、可以续跑，而且**驾驶舱完全不依赖它**：跑不跑都能新建、都能 resume。
文件大了、机器闲着的时候再做：

```bash
cp ~/.hermes/state.db ~/.hermes/state.db.bak-$(date +%Y%m%d-%H%M)   # 它不会替你备份
hermes gateway stop            # 0.23 的 gateway 持有 state.db，不停它会直接拒绝
hermes sessions optimize-storage
hermes gateway start
```

值不值得跑问 `hermes doctor`（那条提示默认只提示、从不自动执行）。

### 从 0.23 的集成构建过来

在同一棵树里 checkout 新 tag，然后跑同样那两条 —— 服务定义仍是「写下它的那一版构建」的快照，
home 的会话归属也仍跟着构建走：

```bash
hermes gateway install --force     # 定义必须描述的是这个构建
hermes sessions adopt              # 幂等；会报出它没有接手的那些
```

存储不需要做什么：这个构建本就在 `state.db` schema 35、config `_config_version` 57 上，没有迁移步骤。

一处只是观感的陷阱：`hermes gateway status` 可能报 `Service definition is stale`。那是手改过 launchd plist
留下的副作用，不是真的不匹配，它建议的 `gateway start` 也解决不了。别去动正在跑的 gateway。

## 安装

### 一条命令 —— 用 npm 上发布的包（对外）

```bash
npx hermes-studio                # 跑一次，不往全局装
npm i -g hermes-studio           # 或者装上，然后直接跑 `hermes-studio`
```

`npx hermes-studio` 在前台运行驾驶舱 —— Ctrl-C 即停，并且会把它拉起的 agent 子进程一并带走。

### 一条命令 —— 仓里的安装脚本

和上面同一件事，把检查与回退写在脚本里（**绝不**用 `sudo`）：

```bash
curl -fsSL https://raw.githubusercontent.com/hermes-studio-org/hermes-studio/main/scripts/install.sh | bash
```

安装脚本（`scripts/install.sh`）会检查 Node、用 npm 全局装上已发布的 `hermes-studio` 包；如果全局目录
不可写，它会退回到用户级前缀（`~/.local`），**绝不**动 `sudo`。装完会打印启动命令和要打开的网址。
除非你显式设置 `HERMES_STUDIO_ALLOW_ROOT=1`，它拒绝以 root 运行。

可用环境变量覆盖默认行为：

| 变量 | 默认值 | 作用 |
|---|---|---|
| `HERMES_STUDIO_VERSION` | `latest` | 固定安装的版本，例如 `0.1.0` |
| `HERMES_STUDIO_INSTALL_DIR` | 未设置 | 安装到该 `npm --prefix`，而不是全局目录 |
| `HERMES_STUDIO_REGISTRY` | npm 官方源 | 拉取用的源 |
| `HERMES_STUDIO_ALLOW_ROOT` | `0` | `1` 允许以 root 运行 |
| `HERMES_STUDIO_NODE_MIN` | `22.5` | 覆盖 Node 版本下限检查 |

```bash
# 固定版本 + 指定前缀
HERMES_STUDIO_VERSION=0.1.0 HERMES_STUDIO_INSTALL_DIR="$HOME/.local" \
  bash scripts/install.sh
```

`npx hermes-studio` 在前台运行驾驶舱 —— Ctrl-C 即停，并且会把它拉起的 agent 子进程一并带走。

### 从源码（一份 checkout）

```bash
git clone https://github.com/hermes-studio-org/hermes-studio.git
cd hermes-studio
npm start                           # 需要时自动装依赖、构建、起服务（scripts/start.sh）
npm run dev -w @hermes-studio/web         # 前端热更新（Vite :5173，局域网可达）
npm run hermes-studio                     # 与 `npx hermes-studio` 同一个 CLI，直接从 checkout 里跑
```

`npm start`（→ `scripts/start.sh`）会检查 Node 版本，`node_modules` 缺失时以
`NODE_ENV=development` 装依赖，前端产物过期时重新构建，然后只起一次服务（无 watcher）。
用 `HERMES_STUDIO_PORT=9000 npm start` 换端口。

## 命令行

```
hermes-studio [options]

  -p, --port <n>     监听端口                        (HERMES_STUDIO_PORT，默认 8788)
  -d, --data <dir>   状态目录（sqlite、登录、设置）
                                                       (HERMES_STUDIO_DATA，默认 ~/.hermes-studio)
  -o, --open         就绪后自动在浏览器打开驾驶舱
      --where        打印解析出的路径后退出（不启动任何东西）
  -h, --help         帮助文本
  -v, --version      打印版本
```

`--where` 值得记住：它会打印服务端**实际**解析出的路径 —— 数据目录、前端产物、随附 APK、
Node 版本 —— 然后退出，什么都不启动。它是「我的数据去哪了」的唯一权威答案（见下文）。

## 首次运行

1. 启动：`hermes-studio`（或 `npx hermes-studio`，或 checkout 里的 `npm start`）。
2. 打开 **http://localhost:8788** 登录。默认凭据：

   ```
   username: admin
   password: 123456      ← 请改掉
   ```

   在应用内改：**设置 → 账号**（第一张卡片）。改了立即生效，并写入
   `<DATA_DIR>/credentials.json`（0600，scrypt 哈希）。
3. 添加后端。后端注册表在首次启动时用内置行播种（见[后端](#后端)）；确认 `hermes` 或 `qoder`
   能解析到，或把某一行指向你自己的命令。
4. **+ new session** → 选一个后端 + 一个工作目录 → 开会话。

你启动的第一个会话会使用你自己 agent 已经在用的 Hermes home（`~/.hermes`），除非后端行里指定了
另一个 —— 见 [HERMES_HOME](#hermes_home)。

### 确认 cockpit 插件已启用

启动时 Studio 会装一个小的 Hermes 插件（`hermes-studio-cockpit`）并请 Hermes 启用它，好让
gateway-owned 会话自己的工具子进程拿到 cockpit 身份（#139）、并注册该会话的技能根（#142）。启用走
`hermes plugins enable`，launcher 托管的 Hermes 可能拒绝。Studio 会按退避重试；如果一直没成，注意
受影响的是哪一半：**CLI** 通道的每条文档命令照样能跑（它有兜底），而**技能**通道没有兜底、会一直
不可用 —— `skill_view` 会回 "not found"。

随时可以查：

```bash
curl -s http://localhost:8788/healthz | grep -o '"agentEnv":"[^"]*"'
```

`enabled` 是健康答案。`installed-not-enabled` 表示插件文件已就位、但允许名单里没有这个 id；在
launcher 外面的 shell 里跑下面这条，然后重启 gateway：

```bash
HERMES_HOME=~/.hermes hermes plugins enable hermes-studio-cockpit
```

`HERMES_STUDIO_AGENT_ENV_PLUGIN=0` 会整步跳过。

## 配置参考

### 环境变量

| 变量 | 默认值 | 含义 |
|---|---|---|
| `HERMES_STUDIO_PORT` | `8788` | 服务端口（从不读裸 `PORT`） |
| `HERMES_STUDIO_DATA` | `~/.hermes-studio` | 状态目录；见[数据目录](#数据目录) |
| `HERMES_STUDIO_BRAND` | 未设置 | 白标 `brand.json` 的路径（或放 `<DATA_DIR>/brand.json`）；下次启动生效的展示名/标语/主题色/图标 —— [branding.zh-CN.md](branding.zh-CN.md) |
| `HERMES_STUDIO_TITLE` | `Hermes Studio` | 本实例自己的名字（tag 标题与 PWA 标签）；显式设置时优先于 `brand.json` 的 `name` |
| `HERMES_STUDIO_HERMES_CMD` | `hermes` | hermes 后端要拉起的可执行文件 |
| `HERMES_STUDIO_QODER_CMD` | `~/.local/bin/qodercli` | qoder 后端同理 |
| `HERMES_STUDIO_HERMES_HOME` | `~/.hermes` | 未在行里指定 home 时的默认 `HERMES_HOME` |
| `HERMES_STUDIO_PERM_TIMEOUT_MS` | `300000`（5 分钟） | 权限提示自动取消前的等待时间 |
| `HERMES_STUDIO_HISTORY_PAGE` | `500` | 对话记录分页大小 |
| `HERMES_STUDIO_TTS_BASE_URL` | 未设置 | 服务端语音合成的 OpenAI 兼容 base（`…/v1`）；不设 = 只用浏览器语音 |
| `HERMES_STUDIO_TTS_API_KEY` / `HERMES_STUDIO_TTS_MODEL` / `HERMES_STUDIO_TTS_VOICE` | – / `tts-1` / `alloy` | 同上 |
| `HERMES_STUDIO_STT_BASE_URL` | 未设置 | 服务端语音识别的 OpenAI 兼容 base；不设 = 只用浏览器识别 |
| `HERMES_STUDIO_STT_API_KEY` / `HERMES_STUDIO_STT_MODEL` / `HERMES_STUDIO_STT_LANGUAGE` | – / `whisper-1` / – | 同上 |
| `DASHSCOPE_API_KEY` / `DASHSCOPE_BASE_URL` | – | 百炼（DashScope）凭据；从进程环境**和** `~/.hermes/.env` 读取 |
| `HERMES_STUDIO_IDE_UPSTREAM` | 未设置 | 要嵌进侧栏 IDE tab 的 code-server（`http://127.0.0.1:8133`）；不设＝完全没有 IDE tab —— 见 [Web IDE](./web-ide-integration.zh-CN.md) |

认证相关：

| 变量 | 默认值 | 含义 |
|---|---|---|
| `HERMES_STUDIO_AUTH` | `on` | `off` = 完全不要登录（仅供本机折腾） |
| `HERMES_STUDIO_USERNAME` | `admin` | 操作员用户名 |
| `HERMES_STUDIO_PASSWORD` | `123456` | 操作员密码（环境里是明文） |
| `HERMES_STUDIO_PASSWORD_HASH` | — | `scrypt:<salt>:<hex>`；设了就优先于 `HERMES_STUDIO_PASSWORD` |
| `HERMES_STUDIO_SESSION_TTL_MS` | 604800000（7 天） | 会话有效期 |
| `HERMES_STUDIO_AUTH_SECRET` | `<DATA_DIR>/auth.secret` | cookie 签名密钥（0600，自动生成） |
| `HERMES_STUDIO_AUTH_TOKEN` | `<DATA_DIR>/auth.token` | 供脚本用的机器令牌（0600，自动生成） |
| `HERMES_STUDIO_LOGIN_MAX_FAILS` / `HERMES_STUDIO_LOGIN_LOCK_MS` | `5` / `30000` | 按 IP 的暴力破解锁定 |
| `HERMES_STUDIO_BASIC_AUTH` | — | 挡在**所有**请求前的 HTTP Basic（`:pass` 只校验密码） |

语音/主题类的环境变量只是**引导值**：之后由设置页（侧栏 ⚙）接管，存到 `<DATA_DIR>/settings.json`
（0600）。页面里的设置优先；环境变量的作用是让一份全新安装在没人打开设置页之前也能正常工作。

### 数据目录

默认 `~/.hermes-studio`。里面有 `hermes-studio.sqlite`（会话 + 记录）、`credentials.json`、`auth.token`、
`auth.secret`、`settings.json`。首次启动时以 `0700` 创建，启动日志会打印它**以及为什么是
这个目录胜出**：

| 顺序 | 规则 |
|---|---|
| 1 | 设置了 `HERMES_STUDIO_DATA` 时用它 —— 每个启动器和 dev/QA 实例都钉住这个 |
| 2 | `~/.hermes-studio`，当它已有内容，或仓内还没有数据时 |
| 3 | `<repo>/packages/server/.data` —— 早于这套布局的既有 checkout |

规则 3 的存在是为了让「悄悄换了目录」的安装不会以空的会话列表启动（那读起来就像是「我的会话
都不见了」）。要迁移这样的 checkout，用 `HERMES_STUDIO_DATA=~/.hermes-studio` 启动一次即可。`hermes-studio --where`
会打印服务端解析的结果，不用靠猜。

任何东西都不会写进 `node_modules`：对已安装的包来说，`<pkg>/packages/server/.data` 会被下一次
`npm i -g hermes-studio` 删掉，连带记录和登录一起没了。

### 端口

| 端口 | 协议 | 用途 |
|---|---|---|
| `HERMES_STUDIO_PORT`（8788） | 纯 HTTP | 局域网、本机回环、`curl`、脚本 —— 无证书警告，CI 不变；**唯一的监听** |
| 5173 | Vite 开发服务器 | 前端热更新，仅在 `npm run dev` 期间 |

两个监听的 handler、路由、鉴权完全相同，只有 socket 不同。

### Web IDE（code-server）

工作区侧栏里有文件树、预览/编辑器和终端，但没有 IDE。把一个自己的 code-server 指给
`HERMES_STUDIO_IDE_UPSTREAM`，侧栏就会多出一个 `ide` tab：

```bash
HERMES_STUDIO_IDE_UPSTREAM=http://127.0.0.1:8133 hermes-studio
```

Hermes Studio 不负责起它，而且它必须**只绑回环** + `--auth none` —— 驾驶舱的 cookie 是唯一的门。
启动形态、三条代理规则、六个会踩的坑：[Web IDE 集成](./web-ide-integration.zh-CN.md)。

### 登录

驾驶舱默认在登录后面。存在两种凭据：

| 凭据 | 怎么传递 | 谁在用 |
|---|---|---|
| 会话 cookie | `HttpOnly` + `SameSite=Lax`，HMAC-SHA256 签名，7 天 | 浏览器（`POST /api/auth/login` 签发） |
| 机器令牌 | `Authorization: Bearer <t>` 或 `?token=<t>` | 脚本、CI、启动器 —— 从 `<DATA_DIR>/auth.token` 读（0600） |

会话是无状态 cookie，服务端索引在 `<DATA_DIR>/sessions.json`（0600），所以吊销和「登出所有设备」
是真实生效的，且能跨重启存活。`HERMES_STUDIO_USERNAME` / `HERMES_STUDIO_PASSWORD` / `HERMES_STUDIO_PASSWORD_HASH`
是引导值；一旦你在「账号」卡片里保存过，就以文件为准。删掉 `credentials.json` 即可回退到环境变量。

### TLS

纯 TCP 隧道（SakuraFrp、`ssh -L`、多数 frp 配置）只是转发字节 —— 它**不会**替你终结 TLS。所以要
在服务端**前面**终结 TLS：放一层反代（Caddy / nginx），或者用自带 `public_tls` 的隧道。

本进程自己只讲纯 HTTP，刻意如此：LAN 这条路不需要证书，`curl`/脚本保持不变；证书的生命周期（签发、
轮换、SAN）留在前置层里，而不是塞进应用。

走 TLS 到达的请求，session cookie 照样是 `Secure`：handler 读 `X-Forwarded-Proto`
（`packages/server/src/auth.ts`），凡设置了这个头的前置层（Caddy 和 nginx 默认都设）都会拿到
`Secure` cookie，本地无需任何配置。

### 后端

| id | 命令 | 说明 |
|---|---|---|
| `hermes` | `hermes acp` | 需要 PATH 上有 Hermes 安装（`hermes acp --check`） |
| `qoder` | `qodercli --acp` | 需要先 `qodercli login`，否则 `newSession` 以 `-32000` 失败 |
| `mock` | `node packages/server/mock/agent.mjs` | 离线开发/QA：假流式、权限提示、崩溃/规划/工具触发 |

新增后端就是 `packages/server/src/acp/backends.ts` 里的一行；协议层永远不变。

## HERMES_HOME

被拉起的 agent CLI 会继承服务端的环境，所以服务端**总是显式设置 `HERMES_HOME`**：行里指定了就用
行里的，否则用默认 —— **你真实的 `~/.hermes`**，也就是你的 gateway 和 Studio 正打开的那个
`state.db`。这就是预期的生产设置：一个会话驱动的是你真正的 agent，带着你的配置、凭据、记忆和会话
列表。

**继承来的** `HERMES_HOME` 会被忽略，所以会话往哪写永远是你选定的东西 —— 在后端行上，或经由
`HERMES_STUDIO_HERMES_HOME`。要让某个会话的数据独立，就在那行的 HERMES_HOME 里写一个目录，不需要任何
许可。

## 作为服务常驻

Hermes Studio 默认在前台跑；一个服务单元能让它跨登录、跨重启常驻。把单元指向你平时用的同一个
`HERMES_STUDIO_DATA`，否则驾驶舱会带着另一份会话列表起来。

**macOS（launchd）** —— `~/Library/LaunchAgents/org.hermes-studio.cockpit.plist`：

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>          <string>org.hermes-studio.cockpit</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/bin/env</string><string>hermes-studio</string><string>--port</string><string>8788</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict><key>HERMES_STUDIO_DATA</key><string>/Users/YOU/.hermes-studio</string></dict>
  <key>RunAtLoad</key>      <true/>
  <key>KeepAlive</key>      <true/>
  <key>StandardOutPath</key>  <string>/tmp/agentus.out.log</string>
  <key>StandardErrorPath</key><string>/tmp/agentus.err.log</string>
</dict>
</plist>
```

```bash
launchctl load  ~/Library/LaunchAgents/org.hermes-studio.cockpit.plist
launchctl kickstart -k gui/$(id -u)/org.hermes-studio.cockpit   # 重启
```

**Linux（systemd，用户单元）** —— `~/.config/systemd/user/agentus.service`：

```ini
[Unit]
Description=Hermes Studio cockpit
After=network.target

[Service]
ExecStart=/usr/bin/env hermes-studio --port 8788
Environment=HERMES_STUDIO_DATA=%h/.hermes-studio
Restart=on-failure

[Install]
WantedBy=default.target
```

```bash
systemctl --user daemon-reload
systemctl --user enable --now hermes-studio
journalctl --user -u hermes-studio -f
```

TODO(verify)：launchd/systemd 单元里 `hermes-studio` 能否被 `env` 解析，取决于 npm 把 bin 装到了哪
（用户级前缀默认不在服务进程的 PATH 上）—— 如果单元起不来，把 `ExecStart` / `ProgramArguments`
改成 `hermes-studio` bin 的绝对路径。

## 升级

```bash
npm i -g hermes-studio@latest            # 或者：npx hermes-studio@latest … 跑一次
```

状态不受影响 —— `~/.hermes-studio`（或 `HERMES_STUDIO_DATA` 指向的地方）不在包内，升级不会删掉它。如果你
用 `HERMES_STUDIO_INSTALL_DIR=~/.local` 装到了某个前缀，就用同一个前缀升级。启动时服务端会一次性接管
既有会话 cookie，而不是把所有设备登出。

### 自托管实例升级后要重启

安装新包只替换磁盘上的文件，不会重启已经在跑的驾驶舱。只要这一版动了服务端、共享代码、启动脚本或
根目录的 `package.json`，就必须重启 `:8788` 才会生效。跳过重启时，旧路由和旧前端包会继续服务：新 CLI
动词会报 `unknown command`，新的界面行为也不会出现。

默认端口上的源码 checkout 用项目自带启动器重启并复核：

1. 停掉当前驾驶舱（或交给服务管理器重启）。
2. 启动升级后的构建；checkout 场景用 `bash scripts/dev.sh promote v0.32.0`。
3. 用 `curl -s --noproxy '*' http://127.0.0.1:8788/healthz` 确认返回 `ok: true`。
4. 用 `curl -s --noproxy '*' http://127.0.0.1:8788/api/version` 确认 commit 已更新，再在浏览器里硬刷新
   （Cmd+Shift+R）载入新的前端包。

重启会短暂中断正在跑的会话，之后会自动恢复。这一版不涉及 gateway 和 Hermes fork，它们不需要重启。

## 卸载

```bash
npm rm -g hermes-studio                  # 删程序（状态保留）
rm -rf ~/.hermes-studio                  # 删状态 —— SQLite、登录、设置
```

装到用户级前缀的话用 `npm rm -g --prefix ~/.local hermes-studio`。卸载**不会**碰 `~/.hermes`（你 agent
自己的数据），也不会碰任何工作目录。

## 排错

**端口被占用。** 用 `hermes-studio --port 9000`，或找出并停掉占用者：
`lsof -nP -iTCP:8788 -sTCP:LISTEN`。Hermes Studio 从不读裸 `PORT`，原因正在于此。

**「没有后端」/ 会话起不来。** 缺少 agent CLI，或它没登录。跑 `hermes acp --check`，或
`qodercli login`（`newSession` 报 `-32000` 就是 qoder 没登录）。在设置里检查后端行的命令；启动
日志和「探测」都会说明命令能否解析。

**登录问题。**

- 忘了密码：删掉 `<DATA_DIR>/credentials.json` 并重启 —— `HERMES_STUDIO_USERNAME` / `HERMES_STUDIO_PASSWORD`
  的引导值（或默认值）重新生效。
- 被暴力破解限制器锁了：**设置 → 登录失败锁定** 会列出被锁的 IP，可 unlock / unlock all。
- 彻底进不去（登录不了就够不到设置页）：删掉 `<DATA_DIR>/sessions.json` 丢掉会话索引，或重启
  服务 —— 内存里的锁定会在启动时清除。

**「我的会话不见了。」** 服务端读的是另一个数据目录。跑 `hermes-studio --where` —— 它会打印数据目录
**以及是哪条规则选中的它**（见本页开头）。常见原因是：某个既有 checkout 的会话在
`<repo>/packages/server/.data`，而现在的安装默认到了 `~/.hermes-studio`。用 `HERMES_STUDIO_DATA` 指向真正有
数据的那份启动一次，例如 `HERMES_STUDIO_DATA=~/.hermes-studio hermes-studio` 或
`HERMES_STUDIO_DATA=<repo>/packages/server/.data hermes-studio`。

**页面能打开但一直显示「reconnecting」。** 某条隧道丢掉了 WebSocket 的 `Upgrade`。实时流走
`/ws`；请换成能透传 WebSocket 的隧道（SakuraFrp 的 TCP+auto-HTTPS 隧道已验证可用）。

**局域网里出现证书警告。** 服务端自己只讲纯 HTTP（`:8788`），所以出现警告说明你是用 IP 直接
访问了终结 TLS 的那层前置（它的证书签的是域名，不是 IP）。要么用纯 HTTP 的 `:8788`，要么用证书
签发的那个名字去访问前置层。
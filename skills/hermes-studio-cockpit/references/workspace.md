# 工作空间：创建与管理

工作空间就是一个普通目录，里面放一份根目录 `AGENTS.md`。它不是 Studio 的数据库对象，也不是项目本身；Studio 只是按会话的工作目录把它显示在左栏。

这份文件管两件事：**创建一个新工作空间**，以及**管理已有的工作空间**（目录怎么放、代码 worktree 怎么建、旧 worktree 怎么清理）。

## 何时用 / 何时不用

用：

- 「帮我建个工作空间」「新建一个工作区」
- 「我想让 agent 在这个目录里工作」
- 「这个目录该怎么组织」
- 「worktrees 里这些旧分支能不能删」

不用：

- 判断一个需求该归哪个已有工作空间——那是导航，不是创建
- 修改已有仓库的代码
- 搬迁或重命名已有工作空间
- 用户只是问「工作空间是什么」，没有要创建

Main Bot 通常只派活、不改项目文件；**用户明确要求创建一个新工作空间时，可以自己动手**。已有工作空间、已有仓库一律先问，不覆盖。

## 先给用户一句解释

如果用户明显不知道工作空间是什么，先说这一句，再问问题：

> 工作空间就是一个普通目录，里面放一份 `AGENTS.md`，告诉 agent 这个目录里的东西怎么放、任务怎么记、哪些不能动。它不是新建数据库，也不是项目本身；以后开会话时把工作目录指到它就行。

不要先讲 PARA，也不要先讲六个目录。

## 三个问题，最多三个

1. **「这个工作空间主要帮你管什么？一句话就行。」**
2. **「它更像：有明确目标的项目 / 长期负责的一件事 / 收集资料和研究 / 我也说不清？」**
3. **「放在哪里？默认 `~/Workspace/<slug>`，可以改。」**

用户说「不知道」「随便」「你看着办」时，直接落到最小版：

> 那我先按最小版建：`AGENTS.md`、`TASKS.md`、`tasks/lessons.md`、`inbox/`、`archive/`。以后需要 `areas/`、`docs/`、`worktrees/` 再加。

不要在用户说「不知道」后继续追问。

## 模板按生命周期，不按行业

| 模板 | 适用 | 核心目录 |
|---|---|---|
| `minimal` | 不确定、第一次用、只是先有个地方放东西 | `AGENTS.md`、`TASKS.md`、`tasks/lessons.md`、`inbox/`、`archive/` |
| `project` | 有明确目标或交付物 | minimal + 项目目录；需要时加 `docs/` |
| `area` | 长期负责、没有终点 | minimal + `areas/`；需要时加 `scripts/`、`data/`、`logs/` |
| `knowledge` | 收集资料、研究、参考 | minimal + `docs/`、`areas/research/` |

`code` 是 `project` 的可选增强；`ops` 是 `area` 的可选增强。不要用 `ops`、`code`、`stock`、`lab` 这类行业或设备名做一级模板——换一个用户、换一台机器就不成立了。

## 路径与已有目录

默认：

```text
~/Workspace/<slug>
```

- `slug` 用英文小写 + 连字符；用户给中文名时，标题保留中文，目录名建议英文 slug。
- 目标目录已存在：先停，告诉用户，问「接管/补全」还是换路径。
- 只列将要新增的文件，不覆盖、不删除已有内容。
- 目标在已有 git 仓库里：不要 `git init`，问用户是建子目录还是换独立目录。

## 落盘前先预览

写文件前给用户看：

```text
将创建：~/Workspace/my-lab/

AGENTS.md
TASKS.md
tasks/lessons.md
inbox/
archive/
```

然后问：

> 就按这个建？

`AGENTS.md` 是受保护的指令文件：Hermes 会弹一次确认，用户点了才会写进去。超时表示他没看到，不是拒绝——确认文件没落地后，再发一次写入即可。

不要一声不吭连续 `mkdir` 和写文件。

## 最小文件写什么

### `.gitignore`

```gitignore
worktrees/
**/data/
**/logs/
**/__pycache__/
*cookie*
*.env*
```

### `AGENTS.md`

至少写：

- 这个工作空间管什么
- 目录表 + 「有没有终点」的放置规则
- `TASKS.md` 索引约定
- `tasks/lessons.md` 纠错登记
- 分支红线（仅 code 场景）
- 常用资产速查

### `TASKS.md`

一需求一行：日期 / slug / 一句话 / 状态。

### `tasks/lessons.md`

错误现象 → 固化的规则。动手前先扫一遍。

## 创建后必须在里面发起一个会话

这一步不是可选的：**只建目录、不在该目录发起会话，这个工作空间不会出现在 Studio 左栏。**

用户已经在这个工作空间里时，直接说「刷新左栏就能看到」。否则用 cockpit CLI 建一个：

```bash
"${STUDIO_COCKPIT_BIN:-$HOME/.hermes-studio/bin/hermes-studio}" session create <workspace-root> --title "<会话名>"
```

刚创建完的会话可能还在 `starting`，等它变成 `ready` 再让用户发消息。

## 代码型工作空间

源码主检出不放在工作空间里，放：

```text
~/Project/<repo>        # 保持在 main/master，长期保留
```

工作空间里的分支副本放：

```text
<workspace>/worktrees/<repo>-<branch-slug>
```

创建：

```bash
git -C ~/Project/<repo> fetch origin
git -C ~/Project/<repo> worktree add \
  <workspace>/worktrees/<repo>-<branch-slug> \
  -b <branch> origin/main
```

规则：

- `worktrees/` 里是 `git worktree` 的代码副本，不是 `git clone`。
- 它和 `~/Project/<repo>` 共享同一个 `.git` object store；不要在 worktree 里再 `git init`。
- 主检出 `~/Project/<repo>` 保持在 main/master；不要在主检出里同时开多个分支。
- `worktrees/` 已在 `.gitignore` 里，不提交进工作空间根仓。
- 不要复制 `.venv`、`node_modules`、数据、模型权重；需要环境时在 worktree 里单独建或复用。
- 新建前先看 `git -C ~/Project/<repo> worktree list`，避免同一分支重复挂。
- `~/Project` 是推荐默认，不是硬规则；用户已有源码路径就沿用。
- 大仓已经存在、又无法搬动时，才在 `worktrees/` 放软链；新建代码工作空间优先用上面的主检出 + worktree 模型。

## 旧 worktree 清理

这是「管理」的另一半。出现这些情况时检查：

- 用户让你管理一个 code workspace
- 用户提到「占地方 / 分支太多 / 旧目录」
- `worktrees/` 超过 5 个，或存在超过 30 天没动的分支

怎么做：

1. `git -C ~/Project/<repo> worktree list --porcelain`
2. 对每个 worktree 取：path、branch、最后一次 commit 时间、`git status --porcelain` 是否干净、是否已合入 main
3. 分类：
   - 已合入 + 干净 + 超过 30 天：可建议删除
   - 未合入 / 有未提交改动：默认保留，先问
   - 主检出：永远不删
4. 给用户一张表，主动问：

   > 你有 3 个超过 30 天没动的 worktree：A、B 可安全删除；C 有未提交改动，我先保留。要删哪几个？

5. 用户确认后才执行：

```bash
git -C ~/Project/<repo> worktree remove <path>
git -C ~/Project/<repo> branch -d <branch>   # 只在已合入时
```

6. 不用 `rm -rf` 删 worktree；不要自动删；不要删有未提交改动或未合入的分支。
7. 删完再跑 `git worktree list` 和 `git worktree prune` 验证。

关键点：**主动发现、主动问、不自动删；脏的、未合入的默认保留。**

## 工作空间专属 skill（可选）

如果这个工作空间需要自己的 skill，放：

```text
<workspace>/.agents/skills/<name>/SKILL.md
```

Hermes 也认：

```text
<workspace>/.hermes/skills/<name>/SKILL.md
```

不要放：

```text
<workspace>/skills/
```

Hermes 不扫描这个路径。

首次使用前需要信任 workspace 根：

```bash
hermes skills trust <workspace-root>
```

`worktrees/` 下每棵独立 checkout 是另一个 root，要各自信任；否则那棵树里的会话看不到 skill 且没有提示。默认不创建空的 `.agents/skills/`，只有真的有一个项目 skill 时才建。

## 验证与交接

建完检查：

- `AGENTS.md`、`TASKS.md`、`tasks/lessons.md` 存在
- 目录与模板一致
- 没有覆盖已有文件
- 没有在已有仓库里重复 `git init`
- 没有个人路径、个人用户名、token
- 工作空间里已经发起至少一个会话（否则左栏看不到）

然后告诉用户：

> 建好了，目录是 `<path>`。我已经在里面发起了一个会话；刷新左栏就能看到。第一句可以直接说「本工作区约定在根目录 AGENTS.md，之后所有工作遵守它」。

## 红线

- 不覆盖、不删除已有目录。
- 不在已有 git 仓库里重复 `git init`。
- 默认不建远端、不 push。
- 不写个人路径、个人 GitHub 用户名、固定端口、token。
- 不把创建工作空间当成编辑现有仓库的授权。
- 用户没有确认目录前，不落盘。
- 不自动删 worktree；删除前必须让用户确认。

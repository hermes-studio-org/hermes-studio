/** Slash-command discovery for the composer.
 *
 * Two levels:
 *   `/` or `/go`            -> the agent's own top-level commands (never invented here)
 *   `/goal ` or `/goal st`  -> `/goal` subcommands, until the operator starts writing free text
 *
 * The second level is deliberately hidden as soon as the token after the command stops looking
 * like a subcommand (for example `/goal 优化` or `/goal add 某个条件`). Subcommands are arguments
 * of their command, not standalone ACP commands. `/goal` mirrors hermes_cli/goal_command.py.
 * The other tables are limited to subcommands the ACP bridge actually routes: `/model reset`
 * (model mutation), `/context all` (gateway read). `/tools` only lists through ACP and `/queue`
 * only enqueues the prompt, so their CLI management verbs are not suggested here.
 */
export function slashPaletteMatches<T extends { name: string }>(commands: readonly T[], query: string): T[] {
  const needle = query.toLowerCase();
  return commands.filter((c) => c.name.toLowerCase().includes(needle)).slice(0, 40);
}

export type SlashSubcommand = {
  name: string;
  /** Optional argument hint, shown after the name. */
  args?: string;
  description: string;
};

/** Canonical `/goal` subcommands. Aliases (`stop`/`done`, `unpause`) still work when typed. */
export const GOAL_SUBCOMMANDS: readonly SlashSubcommand[] = [
  { name: "status", description: "查看目标当前状态" },
  { name: "show", description: "查看完整目标、验收条件与进度" },
  { name: "pause", description: "暂停目标，不自动续跑" },
  { name: "resume", args: "[N]", description: "恢复目标；可追加 N 轮预算" },
  { name: "continue", args: "[N]", description: "追加轮次预算并继续" },
  { name: "add", args: "<验收条件>", description: "添加一条验收条件" },
  { name: "remove", args: "<N|all>", description: "删除验收条件" },
  { name: "subgoals", description: "列出全部验收条件" },
  { name: "wait", args: "<pid> [原因]", description: "等待外部进程结束后再继续" },
  { name: "unwait", description: "取消等待，恢复目标循环" },
  { name: "gate", args: "[list|add|remove|clear]", description: "管理外部验证闸门" },
  { name: "draft", args: "<目标>", description: "起草完成契约" },
  { name: "clear", description: "清除目标（保留聊天记录；stop/done 同义）" },
];

/** Owned second-level completions for the other commands Studio can actually execute over ACP. */
export const COMMAND_SUBCOMMANDS: Readonly<Record<string, readonly SlashSubcommand[]>> = {
  goal: GOAL_SUBCOMMANDS,
  model: [
    { name: "reset", description: "重置回默认模型，清除本会话的模型覆盖" },
  ],
  context: [
    { name: "all", description: "展开全部分类明细" },
  ],
};

export type SlashQuery =
  | { kind: "command"; query: string }
  | { kind: "subcommand"; command: string; query: string };

/** What the composer should be suggesting right now, or null for ordinary text. */
export function slashQueryOf(text: string): SlashQuery | null {
  if (!text.startsWith("/") || text.includes("\n")) return null;
  const command = /^\/(\S*)$/.exec(text);
  if (command) return { kind: "command", query: command[1].toLowerCase() };
  const sub = /^\/([A-Za-z0-9_-]+)\s+([^\s]*)$/.exec(text);
  if (sub) return { kind: "subcommand", command: sub[1].toLowerCase(), query: sub[2].toLowerCase() };
  return null;
}

/** Prefix-filtered subcommands for a command; empty means "hide the palette". */
export function slashSubcommandMatches(command: string, query: string): SlashSubcommand[] {
  const table = COMMAND_SUBCOMMANDS[command.toLowerCase()];
  if (!table) return [];
  const needle = query.toLowerCase();
  if (!needle) return [...table];
  return table.filter((s) => s.name.startsWith(needle));
}

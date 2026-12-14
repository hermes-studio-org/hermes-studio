/**
 * Gateway 重启控制器（0.28.0）：设置页「重启 gateway」按钮的服务端实现。
 *
 * 设计要点（brief: ~/.hermes/cache/scratch/gateway-restart-impl-brief.md）：
 * - gateway 是独立 launchd job；Studio server 在它的进程树之外，由 server 执行重启不会被工具护栏拦。
 * - 优先 `hermes gateway restart`（external-supervisor 下 SIGUSR1 优雅 drain + launchd KeepAlive 拉起）；
 *   只有 CLI 探测全失败才回退 `launchctl kickstart -k`（立即中断在跑的回合，代价不同）。
 * - 探测阶段只跑只读 `gateway status`；绝不拿真 restart 去"试哪个能跑"（红线 8）。
 * - 30s 节流：gateway 自己的 ThrottleInterval=30，更密的点击本就无效；同时挡住并发重复点击。
 *
 * #140（无 installed service 的部署上，重启会把刚起的 gateway 一起杀掉）三处改动：
 * - **P0 `--detach`**：manual fallback 下不带这个 flag 时，替换者就是宿主这条 CLI 子进程本身
 *   （`run_gateway` 的 docstring 明写 foreground、内部不 fork），服务端的超时信号会把它一并带走。
 *   带上 `--detach` 后替换者走 `start_detached_replacement` → 后台 daemon，宿主带不走它。
 *   已安装 service 的部署不受影响：`_cmd_restart` 只在 `--all` 分支与 manual fallback 读这个 flag。
 * - **P1 回执后回读**：CLI 说成功 ≠ 网关真的活了。成功回执之后再读一次 `gateway status`，
 *   只有**正面证据**（status 明说 not running）才把成功翻成失败；读不出来一律不改判。
 * - **P2 兜底分平台**：`launchctl` 是 macOS 专属，别的平台上这条兜底根本不存在，
 *   报成「兜底也失败」会让操作者去查一个不可能成功的命令。
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import type { CronTarget } from "./cron/jobs.js";

export const GATEWAY_RESTART_THROTTLE_MS = 30_000;

export type GatewayCommand = "cli" | "kickstart";

export interface GatewayRestartResult {
  ok: boolean;
  out: string;
  pid?: number;
  command?: GatewayCommand;
  /** 429 时给前端区分「在途/节流」，502 时列出试过的候选（不放 traceback）。 */
  code?: "restart_in_flight" | "cli_failed" | "kickstart_failed" | "verified_down";
  candidates?: string[];
  /** CLI 已被服务端超时信号终止，但输出确认「已受理」：网关会在活跃回合排空后完成切启。 */
  deferred?: boolean;
  /** #140 P1：成功回执之后回读 `gateway status` 确认网关真的在跑。`undefined` = 没验或验不出。 */
  verified?: boolean;
}

export interface CommandResult {
  code: number;
  out: string;
  /** execFile 因服务端超时被信号杀掉；生产执行器填写，假执行器可显式模拟。 */
  timedOut?: boolean;
}

/** 可注入执行器：QA 用假 runner 验节流/解析/失败文案，生产用下面的 execFile 实现。 */
export type CommandRunner = (cmd: string, args: string[], opts: { env: NodeJS.ProcessEnv; timeout: number }) => Promise<CommandResult>;

const defaultRunner: CommandRunner = (cmd, args, opts) => new Promise((resolve) => {
  execFile(cmd, args, { timeout: opts.timeout, env: opts.env, maxBuffer: 64 << 10 }, (err, stdout, stderr) => {
    const out = `${String(stdout ?? "")}${String(stderr ?? "")}`.trim();
    const e = err as (NodeJS.ErrnoException & { killed?: boolean; signal?: string | null }) | null;
    const code = e
      ? (typeof (e as { code?: unknown }).code === "number" ? Number(e.code) : 1)
      : 0;
    resolve({
      code,
      out,
      timedOut: Boolean(e && (e.killed || e.signal || (e as { code?: unknown }).code === "ETIMEDOUT")),
    });
  });
});

/** 与 cron 同一套顺序（红线 8）：显式覆盖 → 后端行 cmd → 新 generation 优先 → 常用路径 → PATH。 */
export function cliCandidates(t: CronTarget): string[] {
  const seen = new Set<string>();
  const list = [
    process.env.AGENTUS_HERMES_CLI || process.env.HERMES_STUDIO_HERMES_CLI || "",
    (t.cmd || "").trim(),
    ...installCandidates(),
    path.join(process.env.HOME || "", ".local", "bin", "hermes-dev"),
    "hermes",
  ];
  return list.filter((c) => c && !seen.has(c) && (seen.add(c), true));
}

function installCandidates(): string[] {
  const out: string[] = [];
  const root = path.join(process.env.HOME || "", ".hermes", "installs");
  // generation 目录名是 32 位 hash，字典序与新旧无关；按 mtime 取最新，老的仍保留作回退。
  const mtime = (p: string): number => { try { return fs.statSync(p).mtimeMs; } catch { return 0; } };
  try {
    const ids = fs.readdirSync(root).map((id) => ({ id, m: mtime(path.join(root, id)) }))
      .sort((a, b) => b.m - a.m || b.id.localeCompare(a.id));
    for (const { id } of ids) {
      const envs = path.join(root, id, "environments");
      let gens: string[] = [];
      try { gens = fs.readdirSync(envs); } catch { continue; }
      gens = gens.map((g) => ({ g, m: mtime(path.join(envs, g)) }))
        .sort((a, b) => b.m - a.m || b.g.localeCompare(a.g)).map((x) => x.g);
      for (const g of gens) out.push(path.join(envs, g, "venv", "bin", "hermes"));
    }
  } catch { /* installs 目录不存在时继续走后面的候选 */ }
  return out;
}

const RUN_RE = /✓\s*Gateway relaunched by its supervisor \(PID\s+(\d+)\)/;
const FAIL_RE = /Supervisor did not relaunch|did not exit|Failed to restart|gateway .*not running/i;
// 「已受理」形状：CLI 在信号发出后、真正切启前打印的排空/延迟提示。只在进程确实被服务端
// 超时信号杀掉时才采信；普通非零退出仍按失败处理，避免把真实错误里的同形词当成功。
const ACCEPTED_RE = /(?:restart\s+)?(?:proceeds|deferred|service restart requested|stopping gateway[^\n]*draining in-flight runs|still draining|drain timed out|will\s+(?:be\s+)?(?:complete|finish|apply)|活跃回合[^。\n]*(?:结束|完成|排空))/i;

// 老 Hermes 没有 `--detach`，argparse 会在**做任何事之前**拒掉它。认这个形状就退回不带 flag
// 重试一次：那次失败发生在 drain 之前，不会多等。
const NO_FLAG_RE = /unrecognized arguments|no such option|unknown option|invalid choice/i;

// #140 P1 的回读判据。只认 `gateway status` 自己打的两类行：
//   ✓ Gateway is running (PID: 30816) / ✓ Gateway is supervised by launchd (PID 30816)
//   ✗ Gateway is not running
// 认不出来的输出一律当「验不出」，不改判——宁可漏报，不可制造新的假失败。
const GW_RUNNING_RE = /✓\s*Gateway is (?:running|supervised)[^\n]*/i;
const GW_DOWN_RE = /✗\s*Gateway is not running/i;
const STATUS_TIMEOUT_MS = 25_000;
/** 回读预算：service 重启路径在 CLI 退出前已等过 runtime，这里只是兜住「刚拉起还没就绪」。 */
const VERIFY_BUDGET_MS = 12_000;
const VERIFY_INTERVAL_MS = 3_000;

const STOP_FLOOR_S = 60;
const CRON_RESERVE_S = 10;
const STOP_HEADROOM_S = 30;
const CLI_HEADROOM_S = 15;
const SERVER_MARGIN_MS = 10_000;
const DEFAULTS = {
  restartAfterTurn: 1800,
  cronDrain: 30,
  restartDrain: 0,
};

function seconds(value: unknown, fallback: number): number {
  const raw = String(value ?? "").trim();
  if (!raw) return fallback;
  if (/^(inf|infinity)$/i.test(raw)) return Number.POSITIVE_INFINITY;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.max(0, n) : fallback;
}

/**
 * How long the SERVER waits for the restart CLI. Mirror the CLI's own exit-wait budget — the
 * in-band after-turn drain plus the supervisor stop envelope (cron drain + reserve/headroom/floor)
 * plus CLI headroom — then add a small server-side margin so we never kill the CLI before it can
 * finish its own wait. A configured infinite drain means "no server timeout" (undefined).
 */
export function restartWaitBudgetMs(t: CronTarget, env: NodeJS.ProcessEnv = process.env): number | undefined {
  const fromConfig = (envName: string, key: string, fallback: number): number => {
    const raw = env[envName];
    if (raw != null && String(raw).trim() !== "") return seconds(raw, fallback);
    try {
      const doc = YAML.parse(fs.readFileSync(path.join(t.home, "config.yaml"), "utf8")) as
        | { agent?: Record<string, unknown> } | null;
      const value = doc?.agent?.[key];
      if (value != null && String(value).trim() !== "") return seconds(value, fallback);
    } catch { /* no config / unreadable → CLI's own default */ }
    return fallback;
  };
  const afterTurn = fromConfig("HERMES_RESTART_AFTER_TURN_TIMEOUT", "restart_after_turn_timeout", DEFAULTS.restartAfterTurn);
  const cron = fromConfig("HERMES_CRON_DRAIN_TIMEOUT", "cron_drain_timeout", DEFAULTS.cronDrain);
  const drain = fromConfig("HERMES_RESTART_DRAIN_TIMEOUT", "restart_drain_timeout", DEFAULTS.restartDrain);
  if (!Number.isFinite(afterTurn) || !Number.isFinite(cron) || !Number.isFinite(drain)) return undefined;
  const cronBudget = cron > 0 ? cron + CRON_RESERVE_S : 0;
  const stop = Math.max(STOP_FLOOR_S, Math.max(drain, cronBudget) + STOP_HEADROOM_S);
  return Math.ceil((afterTurn + stop + CLI_HEADROOM_S) * 1000) + SERVER_MARGIN_MS;
}

/** 502 回执只给已知失败短语或首行人话，traceback / 本机路径只留在服务端日志。 */
function safeOut(raw: string, code: number): string {
  const hit = FAIL_RE.exec(raw);
  if (hit) return hit[0];
  // With `--yes` the CLI's live-session guard prints a `--yes: restart proceeds` banner on stdout
  // before the real work. On an unrecognised failure (code≠0, no FAIL_RE phrase) that banner would
  // be picked as the "first human line" and shown as the error — hiding the actual cause. Skip it.
  const line = raw.split(/\r?\n/).map((l) => l.trim()).find((l) =>
    l && !/^(Traceback|File\s|File "|\^+)/.test(l) && !/^--yes:\s.*proceeds/i.test(l));
  return (line ?? "").slice(0, 160) || `gateway restart 失败（退出码 ${code}）`;
}

export interface GatewayController {
  restart(t: CronTarget): Promise<GatewayRestartResult>;
  /** 供 UI 显示「当前会用哪种方式」；探测只读，不改变节流状态。 */
  probe(t: CronTarget): Promise<{ cli: string | null; candidates: string[] }>;
}

export function createGatewayController(opts: {
  run?: CommandRunner;
  now?: () => number;
  uid?: number;
  throttleMs?: number;
  env?: NodeJS.ProcessEnv;
  /** #140 P2：兜底是 macOS 专属，按平台决定要不要试 launchctl。QA 可注入。 */
  platform?: string;
  /** #140 P1：回读之间的等待。QA 注入空实现以保持快速。 */
  sleep?: (ms: number) => Promise<void>;
  verifyBudgetMs?: number;
  verifyIntervalMs?: number;
} = {}): GatewayController {
  const run = opts.run ?? defaultRunner;
  const now = opts.now ?? Date.now;
  const uid = opts.uid ?? process.getuid?.() ?? 0;
  const throttleMs = opts.throttleMs ?? GATEWAY_RESTART_THROTTLE_MS;
  const env = opts.env ?? process.env;
  let lastStart = 0;      // 完成时写入，作为 30s 冷却起点
  let restarting = false; // 在途锁：长 restart（按 drain 预算计）期间不能再进第二次 exec
  const cache = new Map<string, string>();
  const probes = new Map<string, Promise<string | null>>();

  const probeCli = (t: CronTarget): Promise<string | null> => {
    const hit = cache.get(t.home);
    if (hit) return Promise.resolve(hit);
    const pending = probes.get(t.home);
    if (pending) return pending;
    const candidates = cliCandidates(t);
    const p = (async () => {
      for (const cmd of candidates) {
        const r = await run(cmd, ["gateway", "status"], {
          env: { ...env, HERMES_HOME: t.home }, timeout: 25_000,
        });
        if (r.code === 0) { cache.set(t.home, cmd); return cmd; }
      }
      return null;
    })().finally(() => {
      probes.delete(t.home);
      // 候选列表供 502 回执用（不贴 traceback）。
      lastCandidates.set(t.home, candidates);
    });
    probes.set(t.home, p);
    return p;
  };
  const lastCandidates = new Map<string, string[]>();
  const platform = opts.platform ?? process.platform;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const verifyBudgetMs = opts.verifyBudgetMs ?? VERIFY_BUDGET_MS;
  const verifyIntervalMs = opts.verifyIntervalMs ?? VERIFY_INTERVAL_MS;

  /**
   * #140 P1：重启回执之后回读网关状态。只有 `down`（status 正面说 not running）才够把成功翻成
   * 失败；CLI 不可用、或输出里认不出 running/not-running 一律 `unknown`，不改判——宁可漏报，
   * 不可制造新的假失败。预算内轮询，兜住「service 刚拉起进程、runtime 还没就绪」。
   */
  const verifyUp = async (t: CronTarget): Promise<"up" | "down" | "unknown"> => {
    const cli = cache.get(t.home) ?? (await probeCli(t));
    if (!cli) return "unknown";
    const deadline = now() + verifyBudgetMs;
    let sawDown = false;
    for (;;) {
      const r = await run(cli, ["gateway", "status"], {
        env: { ...env, HERMES_HOME: t.home }, timeout: STATUS_TIMEOUT_MS,
      });
      if (r.code === 0) {
        if (GW_RUNNING_RE.test(r.out)) return "up";
        if (GW_DOWN_RE.test(r.out)) sawDown = true;
      }
      const left = deadline - now();
      if (left <= 0) break;
      await sleep(Math.min(verifyIntervalMs, left));
    }
    return sawDown ? "down" : "unknown";
  };

  return {
    async probe(t) {
      const cli = await probeCli(t);
      return { cli, candidates: lastCandidates.get(t.home) ?? cliCandidates(t) };
    },
    async restart(t) {
      const t0 = now();
      if (restarting || (lastStart && t0 - lastStart < throttleMs)) {
        return { ok: false, out: "30 秒内不可重复重启 gateway（或上一次仍在重启中）", code: "restart_in_flight" };
      }
      restarting = true;
      try {
        const cli = await probeCli(t);
        const candidates = lastCandidates.get(t.home) ?? cliCandidates(t);
        if (!cli) {
          // #140 P2：launchctl 是 macOS 专属。别的平台上这条兜底根本不存在，报成「兜底也失败」
          // 会让操作者去查一个不可能成功的命令；直接告诉他这个形态需要什么。
          if (platform !== "darwin") {
            return {
              ok: false,
              code: "kickstart_failed",
              out: "CLI 探测全失败，且本平台没有 launchctl 兜底重启。请给部署装一个 supervisor"
                 + "（systemd user unit / launchd），或改用 --external-supervisor 由外部主管负责重启。",
              candidates,
            };
          }
          // 兜底：launchctl 直接拉起，代价是立即中断在跑的回合（UI 文案不预设哪种方式）。
          const kick = `/bin/launchctl kickstart -k gui/${uid}/ai.hermes.gateway`;
          const r = await run("/bin/launchctl", ["kickstart", "-k", `gui/${uid}/ai.hermes.gateway`], {
            env: { ...env, HERMES_HOME: t.home }, timeout: 30_000,
          });
          if (r.code !== 0) {
            return { ok: false, out: `CLI 探测全失败且兜底重启也失败：${kick} 退出码 ${r.code}`, code: "kickstart_failed", candidates };
          }
          return { ok: true, out: `CLI 不可用，已用兜底方式重启（会立即中断在跑的回合）：${kick}\n${r.out}`.trim(), command: "kickstart" };
        }

        // 预确认已经由设置页弹窗给过。CLI 侧活动会话守卫不再二次拦截，但会打印一行
        // 「restart proceeds / 活跃回合排空后完成」的受理提示后才等待网关退出。
        const timeout = restartWaitBudgetMs(t, env) ?? 0; // 0 = CLI 配了无限等待，服务端也不设超时
        const runOpts = { env: { ...env, HERMES_HOME: t.home }, timeout };
        // #140 P0：`--detach` 让无 service 形态下的替换者成为后台 daemon，而不是宿主这条 CLI
        // 子进程本身——后者会被服务端超时信号一并杀掉，于是「UI 报已受理、实际不可用」。
        // 老 Hermes 不认这个 flag，argparse 会在做任何事之前拒掉；认那个形状就退回不带 flag 重试。
        let r = await run(cli, ["gateway", "restart", "--yes", "--detach"], runOpts);
        let detached = true;
        if (r.code !== 0 && NO_FLAG_RE.test(r.out)) {
          r = await run(cli, ["gateway", "restart", "--yes"], runOpts);
          detached = false;
        }
        const pidMatch = RUN_RE.exec(r.out);
        // 超时被信号杀掉 + 已受理文案 = 已受理、稍后生效，不是失败（drain 可以远超旧的 90s）。
        // 明确失败文案或普通非零退出仍是失败；受理词单独出现不足以翻案。
        if (r.timedOut && !FAIL_RE.test(r.out) && ACCEPTED_RE.test(r.out)) {
          return {
            ok: true,
            deferred: true,
            out: detached
              ? "已受理：网关会在活跃回合结束后完成切启，无需重复点击；可稍后核对运行状态。"
              : "已受理：网关会在活跃回合结束后完成切启，无需重复点击；可稍后核对运行状态。\n"
                + "（这个 Hermes 版本不支持 --detach：若稍后网关没回来，请给部署装一个 supervisor"
                + "（systemd/launchd）或改用 --external-supervisor。）",
            command: "cli",
          };
        }
        // 判据按 brief：CLI exit 0 + 不含明确失败文案即成功；PID 只是可选回执，没给就不编。
        if (r.code !== 0 || FAIL_RE.test(r.out)) {
          return { ok: false, out: safeOut(r.out, r.code), code: "cli_failed", command: "cli", candidates };
        }
        // #140 P1：CLI 说成功 ≠ 网关真的活了。回读一次；只有 status 正面说 not running 才翻成失败。
        const state = await verifyUp(t);
        if (state === "down") {
          return {
            ok: false,
            code: "verified_down",
            command: "cli",
            candidates,
            out: "重启命令已成功返回，但回读 gateway status 显示网关并未在运行。请查 gateway 日志确认"
               + "替换者为何退出；若这个部署没有 supervisor（systemd/launchd），网关退出后不会自动拉起。",
          };
        }
        return {
          ok: true,
          out: r.out || "gateway restart: ok",
          pid: pidMatch ? Number(pidMatch[1]) : undefined,
          command: "cli",
          // 只在回读**正面确认**在跑时才标 true；验不出就不标，免得 false 被读成「验过且没通过」。
          verified: state === "up" ? true : undefined,
        };
      } finally {
        restarting = false;
        lastStart = now(); // 冷却从完成时刻算，避免长 drain 期间第二发在 30s 后溜进来
      }
    },
  };
}

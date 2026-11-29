/**
 * Gateway 重启控制器（0.28.0）：设置页「重启 gateway」按钮的服务端实现。
 *
 * 设计要点（brief: ~/.hermes/cache/scratch/gateway-restart-impl-brief.md）：
 * - gateway 是独立 launchd job；Studio server 在它的进程树之外，由 server 执行重启不会被工具护栏拦。
 * - 优先 `hermes gateway restart`（external-supervisor 下 SIGUSR1 优雅 drain + launchd KeepAlive 拉起）；
 *   只有 CLI 探测全失败才回退 `launchctl kickstart -k`（立即中断在跑的回合，代价不同）。
 * - 探测阶段只跑只读 `gateway status`；绝不拿真 restart 去"试哪个能跑"（红线 8）。
 * - 30s 节流：gateway 自己的 ThrottleInterval=30，更密的点击本就无效；同时挡住并发重复点击。
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { CronTarget } from "./cron/jobs.js";

export const GATEWAY_RESTART_THROTTLE_MS = 30_000;

export type GatewayCommand = "cli" | "kickstart";

export interface GatewayRestartResult {
  ok: boolean;
  out: string;
  pid?: number;
  command?: GatewayCommand;
  /** 429 时给前端区分「在途/节流」，502 时列出试过的候选（不放 traceback）。 */
  code?: "restart_in_flight" | "cli_failed" | "kickstart_failed";
  candidates?: string[];
}

export interface CommandResult { code: number; out: string }

/** 可注入执行器：QA 用假 runner 验节流/解析/失败文案，生产用下面的 execFile 实现。 */
export type CommandRunner = (cmd: string, args: string[], opts: { env: NodeJS.ProcessEnv; timeout: number }) => Promise<CommandResult>;

const defaultRunner: CommandRunner = (cmd, args, opts) => new Promise((resolve) => {
  execFile(cmd, args, { timeout: opts.timeout, env: opts.env, maxBuffer: 64 << 10 }, (err, stdout, stderr) => {
    const out = `${String(stdout ?? "")}${String(stderr ?? "")}`.trim();
    const code = err
      ? (typeof (err as NodeJS.ErrnoException & { code?: number }).code === "number"
        ? Number((err as NodeJS.ErrnoException & { code: number }).code) : 1)
      : 0;
    resolve({ code, out });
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
} = {}): GatewayController {
  const run = opts.run ?? defaultRunner;
  const now = opts.now ?? Date.now;
  const uid = opts.uid ?? process.getuid?.() ?? 0;
  const throttleMs = opts.throttleMs ?? GATEWAY_RESTART_THROTTLE_MS;
  let lastStart = 0;      // 完成时写入，作为 30s 冷却起点
  let restarting = false; // 在途锁：长 restart（最多 90s）期间不能再进第二次 exec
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
          env: { ...process.env, HERMES_HOME: t.home }, timeout: 25_000,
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
          // 兜底：launchctl 直接拉起，代价是立即中断在跑的回合（UI 文案不预设哪种方式）。
          const kick = `/bin/launchctl kickstart -k gui/${uid}/ai.hermes.gateway`;
          const r = await run("/bin/launchctl", ["kickstart", "-k", `gui/${uid}/ai.hermes.gateway`], {
            env: { ...process.env, HERMES_HOME: t.home }, timeout: 30_000,
          });
          if (r.code !== 0) {
            return { ok: false, out: `CLI 探测全失败且兜底重启也失败：${kick} 退出码 ${r.code}`, code: "kickstart_failed", candidates };
          }
          return { ok: true, out: `CLI 不可用，已用兜底方式重启（会立即中断在跑的回合）：${kick}\n${r.out}`.trim(), command: "kickstart" };
        }

        // The operator already confirmed in the settings-page dialog before this POST. The CLI's
        // `refuse_while_sessions_live` guard would ask again — and with no TTY here (execFile), it
        // refuses outright while any turn is live. Pass `--yes` (alias `--interrupt`, registered on
        // `gateway restart` as dest=interrupt) so the already-confirmed request clears that guard;
        // the guard then prints "--yes: restart proceeds" naming what it interrupts. The fallback
        // kickstart path above does not go through the CLI guard and is untouched.
        const r = await run(cli, ["gateway", "restart", "--yes"], {
          env: { ...process.env, HERMES_HOME: t.home }, timeout: 90_000,
        });
        const pidMatch = RUN_RE.exec(r.out);
        // 判据按 brief：CLI exit 0 + 不含明确失败文案即成功；PID 只是可选回执，没给就不编。
        if (r.code !== 0 || FAIL_RE.test(r.out)) {
          return { ok: false, out: safeOut(r.out, r.code), code: "cli_failed", command: "cli", candidates };
        }
        return {
          ok: true,
          out: r.out || "gateway restart: ok",
          pid: pidMatch ? Number(pidMatch[1]) : undefined,
          command: "cli",
        };
      } finally {
        restarting = false;
        lastStart = now(); // 冷却从完成时刻算，避免长 drain 期间第二发在 30s 后溜进来
      }
    },
  };
}

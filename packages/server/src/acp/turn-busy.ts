// 「这一轮还要跑多久」—— `session_busy` 唯一能回答这个问题的地方（issue #238）。
//
// 0.23 起回合由 gateway 持有：agent 在回合开始时往 `<HERMES_HOME>/state.db` 的
// `session_turn_leases` 写一行（`conversation_id / holder / acquired_at / expires_at`），回合期间
// 续期，正常结束时删掉。被腰斩的回合（自己 promote 重启、进程被杀）既不再续期也不立刻删，于是一句
// `session_busy` 能连着说十几分钟 —— 而客户端只知道「不让进」，不知道还要等多久。
//
// 这里只**读**：拿会话的 ACP id 去查那一行，返回剩余毫秒 + holder 的 pid 还在不在。看不到行（库不在、
// 没表、没有租约）就返回 null，让调用方退回旧的「重试几次」行为 —— 绝不猜一个数字糊弄人。
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { startedAtOf } from "../instance-lock.js";
import { assertSqliteColumns, warnSqliteUnavailable } from "./sqlite-schema.js";

export interface BusyTurnEta {
  /** 租约到期还剩多少毫秒（>= 0，已经过期就是 0）。 */
  remainingMs: number;
  /** 谁还攥着：`…:pid=<n>:…`，写进日志用。 */
  holder: string;
  /** 这一行自己声明的到期时刻（epoch ms）。 */
  expiresAt: number;
  /** 持有者身份还在吗：`true` 还是取得租约的那个进程、`false` 确定不是了（pid 没了、PID 被别的新进程
   *  复用、holder 的 pidns 与本机不同）、`null` 说不清（没带 pid，或 pid 就是本进程）。判的是**身份**
   *  而不是「这个数字现在有没有人用」：容器重建后数字 PID 会被无关进程占住（#183）。启动时间读不到时
   *  保守地以「pid 仍在」为准（宁可多等一下，也不抢一个可能还在跑的回合）。`false` 才允许「不等它、
   *  直接去试」；`null` 只能等。
   *
   *  pidns 边界：同机 / 同一 PID namespace（含 macOS，无 PID namespace）按 fork 的 pid 判据对齐。
   *  跨 namespace 的行读成 `false` 是 #115 的边缘限制，仍按 issue 的死 holder 场景优先；#183 修的是
   *  「别人复用数字 PID」被误认成活着的原持有者。 */
  holderAlive: boolean | null;
  /** 这一行租约**还在**。判「agent 侧有没有一轮在跑」只认这个布尔，不认 `remainingMs`：
   *  TTL 只是一句预告（实测 540s、回合中途不续期），超过 9 分钟的回合会读到 `remainingMs === 0`
   *  而**那一轮仍在跑**。用剩余时间当判据，冷槽位的「停」就会对任何长回合说「没有回合在跑」——
   *  正是 #107 要消灭的那句谎。 */
  held: true;
}

/** holder 里的 `pid=<n>`（gateway 与 agent 的约定，`hermes_state._compression_lock_holder_process_is_dead`）。 */
function holderPid(holder: string): number {
  const m = /(?:^|:)pid=(\d+)(?::|$)/.exec(holder || "");
  return m ? Number(m[1]) : 0;
}

/** holder 里的 `pidns=<inode>`（fork 的 `holder_namespace_token()` 写进来的）。 */
function holderPidns(holder: string): string | null {
  const m = /(?:^|:)pidns=(\d+)(?::|$)/.exec(holder || "");
  return m ? m[1] : null;
}

/** 本机的 pid 还活着吗。只认「确定没了」（ESRCH），别人的进程（EPERM）算活着。 */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** 本进程所在 PID namespace 的 inode（Linux `/proc/self/ns/pid`）；非 Linux 或读不到返回 null。 */
function localPidNamespace(): string | null {
  if (process.platform !== "linux") return null;
  try {
    const m = /\[(\d+)\]/.exec(fs.readlinkSync("/proc/self/ns/pid"));
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

/** `ps -o lstart=` 只有秒精度，租约时间戳可带毫秒；这个容差避免把同秒启动的进程误判成复用。 */
const PID_REUSE_SLACK_MS = 2000;

/** watchdog 每秒 + `#awaitTurnGone` 每 120ms 会重复问同一个 pid；活进程的启动时间不会变，缓存 5s
 *  省掉同步 `ps` 子进程。只缓存成功的值：读不到时下次照样重试。
 *  唯一的误差窗口：旧持有者的 pid 在缓存写入后 5s 内被新进程复用，旧值（≤ acquired_at）会让它
 *  在这 5s 内仍读成 alive —— 方向是保守延迟回收，不会误抢一个活回合，5s 后重探自愈。 */
const startedAtCache = new Map<number, { at: number; value: number }>();
function cachedStartedAt(pid: number): number | null {
  const hit = startedAtCache.get(pid);
  if (hit && Date.now() - hit.at < 5000) return hit.value;
  const value = startedAtOf(pid);
  if (value === null) return null;
  if (startedAtCache.size > 512) startedAtCache.clear();
  startedAtCache.set(pid, { at: Date.now(), value });
  return value;
}

export interface HolderIdentityProbes {
  pidAlive(pid: number): boolean;
  pidStartedAt(pid: number): number | null;
  localPidNamespace(): string | null;
  selfPid: number;
}

const DEFAULT_PROBES: HolderIdentityProbes = {
  pidAlive,
  pidStartedAt: cachedStartedAt,
  localPidNamespace,
  selfPid: process.pid,
};

/**
 * 这一个租约的持有者还是「取得租约的那个进程」吗？
 *
 * `acquired_at` 是原持有者写下这行的时间；原持有者必然在该时刻之前就已经启动。所以当同一个数字 PID
 * 现在对应的进程启动时间**晚于** acquired_at，它只可能是后来复用的无关进程（#183），不能当原持有者。
 * pidns 对得上/读不到时才用这条 pid 探测；pidns 明确不同说明根本不是本 namespace 的进程。
 */
export function judgeHolderAlive(
  holder: string,
  acquiredAtMs: number,
  probes: HolderIdentityProbes = DEFAULT_PROBES,
): boolean | null {
  const pid = holderPid(holder);
  if (!(pid > 0) || pid === probes.selfPid) return null;
  if (!probes.pidAlive(pid)) return false;

  const holderNs = holderPidns(holder);
  const localNs = holderNs ? probes.localPidNamespace() : null;
  if (holderNs && localNs && holderNs !== localNs) return false;

  const startedAt = probes.pidStartedAt(pid);
  if (startedAt === null) {
    // 探测不到启动时间（ps 短暂失败/权限）：刚读活着的进程可能已退出，保守地再确认一次。
    return probes.pidAlive(pid) ? true : false;
  }
  if (acquiredAtMs > 0 && startedAt > acquiredAtMs + PID_REUSE_SLACK_MS) return false;
  return true;
}

/** 会话在 agent 侧有没有一轮（以及还剩多久）。**读到行就返回**（哪怕已经过期，`held` 说明它还在）；
 *  没有行、读不到（库不在 / 没表 / 被锁）才返回 null —— 后者是「不知道」，调用方不许把它当成「没有」。
 *
 *  `home` 是该后端自己的 HERMES_HOME；`conversationIds` 按「最可能命中」的顺序给（ACP 会话 id、
 *  它的压缩链根、行 id）。租约键是 conversation（= 谱系根），本地会话通常就是 ACP id 本身。 */
/** A read that FAILED is not the same as a read that found NO ROW. `unavailable` names the reason;
 *  `eta:null` with `unavailable:null` means "no lease row". Callers that need to distinguish the two
 *  (the watchdog, #115) must use this shape instead of the legacy `busyTurnEta()` wrapper. */
export interface BusyTurnState {
  eta: BusyTurnEta | null;
  unavailable: string | null;
}

export function busyTurnState(
  home: string | null,
  conversationIds: (string | null | undefined)[],
): BusyTurnState {
  const ids = conversationIds.filter((id): id is string => typeof id === "string" && id.length > 0);
  if (!home || !ids.length) return { eta: null, unavailable: "no home or conversation id" };
  const dbPath = path.join(home, "state.db");
  if (!fs.existsSync(dbPath)) return { eta: null, unavailable: `no state.db at ${dbPath}` };
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 250 });
    // #136: validate ONCE at open time. A renamed column is a schema drift, NOT an empty result.
    assertSqliteColumns(db, dbPath, "session_turn_leases", ["conversation_id", "holder", "acquired_at", "expires_at"]);
    const placeholders = ids.map(() => "?").join(",");
    const row = db
      .prepare(`SELECT holder, acquired_at, expires_at FROM session_turn_leases WHERE conversation_id IN (${placeholders})`)
      .get(...ids) as { holder?: string; acquired_at?: number; expires_at?: number } | undefined;
    if (!row || typeof row.expires_at !== "number") return { eta: null, unavailable: null };
    const holder = String(row.holder ?? "");
    const acquiredAtMs = typeof row.acquired_at === "number" ? Math.round(row.acquired_at * 1000) : 0;
    return {
      eta: {
        remainingMs: Math.max(0, Math.round(row.expires_at * 1000 - Date.now())),
        held: true,
        holder,
        expiresAt: Math.round(row.expires_at * 1000),
        holderAlive: judgeHolderAlive(holder, acquiredAtMs),
      },
      unavailable: null,
    };
  } catch (err) {
    warnSqliteUnavailable("busyTurnEta", err);
    return { eta: null, unavailable: err instanceof Error ? err.message : String(err) };
  } finally {
    try { db?.close(); } catch { /* already closed */ }
  }
}

/** Backwards-compatible wrapper for callers that only need "is a turn running". */
export function busyTurnEta(home: string | null, conversationIds: (string | null | undefined)[]): BusyTurnEta | null {
  return busyTurnState(home, conversationIds).eta;
}

/** 残留租约：行还在，但持有者身份确定不在了（进程没了 / PID 被复用 / 换了 pidns；#117、#183）。
 *  gateway 只在下一次 acquire 时回收这行；已过期的行它会立刻回收（本 issue 的复现条件），未过期的
 *  跨 pidns 残留行 gateway 仍保守 defer 到 TTL（不抢 sibling namespace 的活租约，#115）—— Studio
 *  先解除自己的挡板，不会永久 foreignBusy，但那种行要等 TTL 才真正开新回合。
 *  驾驶舱若只看「行在不在」就会把残留当成在跑的回合 —— 每条消息都去 cancel 一个死回合，
 *  15 s 超时后报错，永不自愈。PID 被无关进程复用不等于原持有者活着（#183），所以判据是身份而不是
 *  数字 PID 的存活。只用 holderAlive===false，不用 `remainingMs`：TTL 是静态预告、
 *  长回合中途不续期，拿过期当判据会把任何长回合读成「没有回合」（#107 消灭过的那句谎）。 */
export function isStaleTurnLease(eta: BusyTurnEta | null): boolean {
  return eta !== null && eta.holderAlive === false;
}

/** 给人看的等待描述：`约 6 分 12 秒`。 */
export function waitWords(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  if (total < 60) return `约 ${total} 秒`;
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return seconds ? `约 ${minutes} 分 ${seconds} 秒` : `约 ${minutes} 分钟`;
}

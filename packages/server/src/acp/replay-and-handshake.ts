/** #135 — the one resume-time write that used to bypass `withFenceRetry`.
 *
 * A config replay is a CAS write against the agent-owned session state. During resume the agent
 * itself is still settling modes/models, so a `revision_conflict` is expected, not exceptional.
 * Keeping the helper separate makes the retry path directly testable with a stub connection and
 * keeps the policy in one place (`acp/fence-retry.ts`).
 */
import { withFenceRetry } from "./fence-retry.js";

export interface ConfigOptionReplay {
  id: string;
  currentValue: unknown;
}

/** Replay one remembered config option. `onFailure` only sees errors that survived the retry. */
export async function replayConfigOption(
  conn: { setSessionConfigOption: (args: { sessionId: string; configId: string; value: string }) => Promise<unknown> },
  sessionId: string,
  cfg: ConfigOptionReplay,
  onFailure?: (cfg: ConfigOptionReplay, err: unknown) => void,
): Promise<boolean> {
  const id = String(cfg.id ?? "");
  if (!id || cfg.currentValue == null || cfg.currentValue === "") return false;
  try {
    await withFenceRetry(() =>
      conn.setSessionConfigOption({ sessionId, configId: id, value: String(cfg.currentValue) }),
    );
    return true;
  } catch (err) {
    onFailure?.(cfg, err);
    return false;
  }
}

/** The two toolset spellings sent during the `todo` → `todo_list` rename (#137).
 *
 * Keeping them in one exported place means both handshake keys are guaranteed to carry the same
 * pair, and a test can prove the dual-send without standing up an ACP agent.
 */
export const DISABLED_TOOLSETS_FOR_COCKPIT = ["todo", "todo_list"] as const;

export function cockpitHandshakeMeta(): Record<string, unknown> {
  return {
    hermesStudio: { disabled_toolsets: [...DISABLED_TOOLSETS_FOR_COCKPIT] },
    agentus: { disabled_toolsets: [...DISABLED_TOOLSETS_FOR_COCKPIT] },
  };
}

import type { ConfigOptionView, SessionModeState } from "../../shared/src/index";

/**
 * The Hermes fork's ACP modes and its `edit_approval_policy` config option are two names for ONE
 * decision (`acp_adapter/modes.py`): mode id ↔ policy value. The settings popover renders the
 * mode selector from `modes.availableModes` and every select config option from `configOptions`,
 * so a backend that advertises both shows the same three choices twice.
 *
 * Detect it by the SHAPE of what the agent advertised — the mode ids, the policy values and the
 * pairwise display names — never by an option id: the judgement is "this control repeats the
 * permission decision", not "this control is named ...". A Qoder session (no such config option)
 * or a backend with a partial/extra mapping is left alone.
 */
export const MODE_APPROVAL_POLICY_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["default", "ask"],
  ["accept_edits", "workspace_session"],
  ["dont_ask", "session"],
];

/**
 * The list the settings popover actually renders. Keeping the filter here (rather than inline in
 * JSX) makes the dedupe testable — and mutable: delete the `isDuplicatePermissionConfig` clause
 * and the units go red.
 */
export function chatSettingsConfigOptions<T extends ConfigOptionView>(
  options: readonly T[],
  modes: SessionModeState | null | undefined,
  hidden: readonly (T | null | undefined)[],
  isContextWindow: (option: T) => boolean,
): T[] {
  return options.filter((o) => o.type === "select" && !!o.options?.length
    && !hidden.includes(o) && !isContextWindow(o) && !isDuplicatePermissionConfig(o, modes));
}
export function isDuplicatePermissionConfig(
  option: ConfigOptionView,
  modes: SessionModeState | null | undefined,
): boolean {
  if (option.type !== "select" || !option.options?.length || !modes?.availableModes?.length) return false;
  const byId = new Map(modes.availableModes.map((m) => [m.id, m]));
  const byValue = new Map<string, string>();
  for (const opt of option.options) byValue.set(String(opt.value), opt.name);
  for (const [modeId, policy] of MODE_APPROVAL_POLICY_PAIRS) {
    const mode = byId.get(modeId);
    const name = byValue.get(policy);
    if (!mode || name === undefined || mode.name !== name) return false;
  }
  // A superset / subset is a different control; only an exact one-to-one repeat is hidden.
  return modes.availableModes.length === MODE_APPROVAL_POLICY_PAIRS.length
    && option.options.length === MODE_APPROVAL_POLICY_PAIRS.length;
}

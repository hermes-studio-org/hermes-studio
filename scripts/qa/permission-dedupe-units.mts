// Permission-control dedupe units (0.44.5).
//
// The rule is "the backend advertised the SAME decision twice", not "an option happens to be
// named edit_approval_policy". These fixtures use the real Hermes 0.23 handshake shape and
// deliberately give the duplicate other ids/names, so a hardcoded-name implementation fails.
//
//   npx tsx scripts/qa/permission-dedupe-units.mts
import { chatSettingsConfigOptions, isDuplicatePermissionConfig, MODE_APPROVAL_POLICY_PAIRS } from "../../packages/web/src/permission-controls.js";
import type { ConfigOptionView, SessionModeState } from "../../packages/shared/src/index.js";

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = ""): void => {
  if (ok) { pass++; console.log(`  ok   ${name}`); }
  else { fail++; console.error(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
};

const hermesModes: SessionModeState = {
  currentModeId: "dont_ask",
  availableModes: MODE_APPROVAL_POLICY_PAIRS.map(([modeId], i) => ({
    id: modeId,
    name: ["Default", "Accept Edits", "Don't Ask"][i],
    description: ["Ask before edits.", "Workspace edits.", "Session edits."][i],
  })),
};

const option = (id: string, name: string, pairs = MODE_APPROVAL_POLICY_PAIRS): ConfigOptionView => ({
  id,
  name,
  type: "select",
  currentValue: pairs[0][1],
  options: pairs.map(([, policy], i) => ({ value: policy, name: ["Default", "Accept Edits", "Don't Ask"][i] })),
});

check("Hermes: the mode selector's policy twin is recognised by shape, not by id",
  isDuplicatePermissionConfig(option("something-else", "任意名字"), hermesModes));
check("the real handshake id and label are recognised too",
  isDuplicatePermissionConfig(option("edit_approval_policy", "Edits"), hermesModes));

const unrelated = { ...option("other", "Other"), options: [
  { name: "Default", value: "ask" }, { name: "Accept Edits", value: "nope" }, { name: "Don't Ask", value: "session" },
] };
check("an unrelated select that merely shares two values stays visible",
  !isDuplicatePermissionConfig(unrelated, hermesModes));

const renamed = option("other", "Other", MODE_APPROVAL_POLICY_PAIRS);
renamed.options = renamed.options!.map((o, i) => ({ ...o, name: ["A", "B", "C"][i] }));
check("a control whose labels do not match the modes is not the same decision",
  !isDuplicatePermissionConfig(renamed, hermesModes));

const partial = option("other", "Other", MODE_APPROVAL_POLICY_PAIRS.slice(0, 2));
check("a partial mapping is not treated as the same decision",
  !isDuplicatePermissionConfig(partial, hermesModes));

const superset = option("other", "Other", [...MODE_APPROVAL_POLICY_PAIRS, ["extra_mode", "extra"]]);
check("a superset is a different control and stays visible",
  !isDuplicatePermissionConfig(superset, hermesModes));

check("no advertised modes: nothing to duplicate, keep the option",
  !isDuplicatePermissionConfig(option("edit_approval_policy", "Edits"), null));
check("a non-select option is never a duplicate of the mode selector",
  !isDuplicatePermissionConfig({ ...option("edit_approval_policy", "Edits"), type: "boolean" }, hermesModes));
check("Qoder shape (no config option at all) leaves the mode list as the only control",
  hermesModes.availableModes.length === 3
    && !isDuplicatePermissionConfig(option("edit_approval_policy", "Edits"), { currentModeId: "", availableModes: [] }));

// The list the popover actually renders — this is what the mutation checks.
const edits = option("edit_approval_policy", "Edits");
const effort = option("effort", "thinking depth", MODE_APPROVAL_POLICY_PAIRS.slice(0, 2));
effort.options = [{ value: "none", name: "none" }, { value: "medium", name: "medium" }];
const context = option("context_budget", "Context budget", MODE_APPROVAL_POLICY_PAIRS.slice(0, 1));
context.options = [{ value: "auto", name: "Auto" }];
const other = option("other", "Other", MODE_APPROVAL_POLICY_PAIRS.slice(0, 1));
other.options = [{ value: "x", name: "X" }];
const shown = chatSettingsConfigOptions(
  [edits, effort, context, other], hermesModes, [effort], (o) => o.id === "context_budget",
);
check("settings popover drops the duplicate but keeps unrelated options",
  shown.map((o) => o.id).join(",") === "other", shown.map((o) => o.id).join(","));
check("a Qoder-shaped session keeps every advertised option",
  chatSettingsConfigOptions(
    [edits, other], { currentModeId: "", availableModes: [] }, [], () => false,
  ).map((o) => o.id).join(",") === "edit_approval_policy,other");

console.log(`\npermission dedupe units：${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

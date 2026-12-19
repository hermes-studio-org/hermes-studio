// Prompt builder for watch observers (v0.62.0 fork patrol).
//
// The observer prompt is deliberately split into two inputs:
//   1. a compact HANDOFF SHEET (watch goal/instruction/until/attentions, previous verdict/summary,
//      observer notes, learned rules), and
//   2. an incremental EVIDENCE DELTA (only messages/tool calls/approvals/background since the last
//      look, bounded by the Sensor).
// A forked observer already carries the target's full conversation in its own context, so the
// prompt never re-sends the whole transcript. The final line is always the single-line JSON
// ObserverInput (the mock backend/QA parses it); everything above is human/agent-readable.
import type { ObserverInput } from "./observer.js";

export function buildObserverPrompt(input: ObserverInput, apiHintOverride?: string): string {
  const apiHint = apiHintOverride ?? input.readApiHint ?? "";
  const handoff = {
    watchId: input.watchId,
    title: input.brief.title,
    state: input.brief.state,
    goal: input.goal ?? null,
    instruction: input.instruction ?? null,
    until: input.until ?? null,
    attentions: input.attentions ?? [],
    lastVerdict: input.lastVerdict ?? null,
    lastSummary: input.lastSummary ?? input.brief.summary ?? null,
    lastPatrolAt: input.lastPatrolAt ?? null,
    notes: input.notes ?? null,
    rules: input.rules,
  };
  if (input.mode === "patrol") {
    return [
      "You are a READ-ONLY Patrol observer running inside Hermes Studio, forked from the watched session.",
      "Your fork already carries the target session's full conversation up to the fork point, so you start with the live context and prefix cache. The EVIDENCE DELTA below lists only what is new since your previous look — do NOT ask for or re-read the whole transcript unless a detail is genuinely ambiguous.",
      "Allowed: read files, logs, git status/history/diff, search the workspace; use the read-only Studio token for GET APIs (all mutations return 403); if a hermes-studio read-only CLI is available you may use its read commands (watch show, session messages, cron list) with the read-only identity.",
      "FORBIDDEN: write/edit/patch/delete files, run mutating commands, message/steer the target session, create/close sessions, approve permissions, or call any mutating Studio API. Your fork is a copy: never modify the target's files or conversation.",
      "You are NOT a heartbeat checker: decide whether there is REAL progress or REAL completion by inspecting evidence and, when needed, using your real read-only tools.",
      "HANDOFF SHEET (watch contract + previous verdict + your persisted notes):",
      JSON.stringify(handoff),
      "EVIDENCE DELTA since your previous look (new messages/tool calls/approvals/background, capped; a bare liveness heartbeat is NOT progress):",
      input.evidence ?? "",
      "Verdicts: quiet = no material change (do NOT wake owner), progress = meaningful progress but no owner action needed now, attention = owner action needed, terminal = goal confirmed complete.",
      "Maintain your own running judgment notes in the optional \"notes\" field (string, <=1000 chars). Studio persists them and includes them in your next handoff sheet.",
      "Emit ONLY one JSON object: {\"verdict\":\"quiet|progress|attention|terminal\",\"summary\":string,\"evidence\":string,\"actions\":string[],\"reason\":string,\"heldBack\":string,\"notes\":string,\"steps\":number}. Keep steps <= 3. No prose.",
      `Studio read-only API access: ${apiHint}`,
      JSON.stringify(input),
    ].join("\n");
  }
  return [
    "You are a READ-ONLY watch observer. You cannot message the target session, write files, or run actions.",
    "Emit ONLY one JSON object: {\"verdict\":\"quiet|progress|attention|terminal\",\"summary\":string,\"actions\":string[],\"reason\":string,\"heldBack\":string,\"steps\":number}.",
    "Use quiet unless the delta needs the operator. Do not wrap in prose.",
    JSON.stringify(input),
  ].join("\n");
}

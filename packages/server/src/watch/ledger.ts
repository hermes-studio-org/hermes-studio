// Intent / evaluation ledger (issue #157 §7.3 #11, §7.5 #14).
// Pure rules over Store: goals + steps, plan proposals that only apply on accept, and an
// idempotent evaluation ledger keyed by (contractHash, runId, attempt).
import { randomUUID } from "node:crypto";
import type {
  EvalDecision, EvalVerdict, EvaluationView, GoalView, PlanProposalView,
} from "../../../shared/src/index.js";
import type { Store } from "../store/store.js";

const VERDICTS: EvalVerdict[] = ["verified", "partial", "unknown", "contradicted"];
const DECISIONS: EvalDecision[] = ["continue", "replan", "escalate", "stop"];

export interface EvaluateInput {
  goalId?: string | null;
  contractHash: string;
  runId: string;
  attempt: number;
  verdict: EvalVerdict;
  /** Human approval of a verified result: approved → stop, not approved → escalate. */
  approved?: boolean;
  evidenceDigest: string;
  summary?: string;
  at?: number;
}

export class GoalLedger {
  #store: Store;
  #now: () => number;

  constructor(deps: { store: Store; now?: () => number }) {
    this.#store = deps.store;
    this.#now = deps.now ?? (() => Date.now());
  }

  createGoal(input: { title: string; steps?: Array<{ id?: string; title: string; state?: string }> }): GoalView {
    const title = String(input.title ?? "").trim();
    if (!title) throw Object.assign(new Error("title is required"), { field: "title" });
    const now = this.#now();
    return this.#store.createGoal({
      id: `g_${randomUUID().slice(0, 12)}`,
      title,
      steps: (input.steps ?? []).map((s, i) => ({ id: s.id || `s${i + 1}`, title: s.title, state: s.state })),
      createdAt: now,
    });
  }

  list(): GoalView[] {
    return this.#store.listGoals();
  }

  get(id: string): GoalView | null {
    return this.#store.getGoal(id);
  }

  /** Plan changes NEVER mutate steps directly: they become a pending proposal. */
  propose(goalId: string, input: { title: string; reason?: string; steps: Array<{ id?: string; title: string; state?: string }> }): PlanProposalView {
    const goal = this.#store.getGoal(goalId);
    if (!goal) throw Object.assign(new Error("goal not found"), { status: 404 });
    if (!input?.title || !Array.isArray(input.steps)) throw Object.assign(new Error("title and steps are required"), { field: "steps" });
    return this.#store.createProposal({
      id: `p_${randomUUID().slice(0, 12)}`,
      goalId,
      title: input.title,
      reason: input.reason ?? "",
      steps: input.steps.map((s) => ({ id: s.id, title: s.title, state: (s.state as any) })),
      createdAt: this.#now(),
    });
  }

  decideProposal(id: string, decision: "accepted" | "dismissed"): PlanProposalView | null {
    const now = this.#now();
    const decided = this.#store.decideProposal(id, decision, now);
    if (!decided) return null;
    if (decision === "accepted" && decided.status === "accepted") {
      this.#store.replaceGoalSteps(decided.goalId, decided.steps, now);
      this.#store.updateGoal(decided.goalId, { updatedAt: now });
    }
    return decided;
  }

  /** Step-state progress (in_progress/done/blocked) is allowed; titles/steps require a proposal. */
  updateStep(goalId: string, stepId: string, patch: { title?: string; state?: string }): GoalView | null {
    const goal = this.#store.getGoal(goalId);
    if (!goal) return null;
    const cur = goal.steps.find((s) => s.id === stepId);
    if (!cur) return null;
    if (patch.title !== undefined && patch.title !== cur.title) {
      throw Object.assign(new Error("plan changes require a proposal"), { code: "proposal_required" });
    }
    if (patch.state !== undefined && !["pending", "in_progress", "done", "blocked", "skipped"].includes(patch.state)) {
      throw Object.assign(new Error("invalid step state"), { field: "state" });
    }
    this.#store.setGoalStep(goalId, stepId, { state: patch.state, updatedAt: this.#now() });
    this.#store.updateGoal(goalId, { updatedAt: this.#now() });
    return this.#store.getGoal(goalId);
  }

  evaluate(input: EvaluateInput): { evaluation: EvaluationView; duplicate: boolean; proposal?: PlanProposalView } {
    if (!input?.contractHash || !input?.runId || !Number.isFinite(input.attempt)) {
      throw Object.assign(new Error("contractHash, runId and attempt are required"), { field: "key" });
    }
    if (!VERDICTS.includes(input.verdict)) throw Object.assign(new Error("invalid verdict"), { field: "verdict" });
    const existing = this.#store.getEvaluation(input.contractHash, input.runId, input.attempt);
    if (existing) {
      const same = existing.verdict === input.verdict && existing.evidenceDigest === input.evidenceDigest
        && (existing.summary ?? "") === (input.summary ?? "");
      if (!same) {
        throw Object.assign(new Error("evaluation key replay with different input"), { code: "evaluation_conflict" });
      }
      return { evaluation: existing, duplicate: true };
    }
    const now = input.at ?? this.#now();
    const decision = this.#decide(input);
    const evaluation = this.#store.addEvaluation({
      goalId: input.goalId ?? null, contractHash: input.contractHash, runId: input.runId,
      attempt: input.attempt, verdict: input.verdict, decision,
      evidenceDigest: input.evidenceDigest, summary: input.summary ?? "", createdAt: now,
    });
    let proposal: PlanProposalView | undefined;
    const goalId = input.goalId ?? null;
    if (goalId) {
      const goal = this.#store.getGoal(goalId);
      if (goal) {
        const stalled = goal.evaluations.slice(-3); // getGoal already includes this evaluation
        const stalled3 = stalled.length === 3 && stalled.every((e) => e.verdict !== "verified");
        const needsReplan = input.verdict === "contradicted" || stalled3;
        const hasPending = goal.proposals.some((p) => p.status === "pending");
        if (needsReplan && !hasPending) {
          proposal = this.#store.createProposal({
            id: `p_${randomUUID().slice(0, 12)}`, goalId, title: `重规划：${goal.title}`,
            reason: input.verdict === "contradicted" ? "评测矛盾（contradicted）" : "连续 3 次未验证通过",
            steps: goal.steps.map((s) => ({ id: s.id, title: s.title, state: s.state })),
            createdAt: now,
          });
        }
        if (decision === "stop") this.#store.updateGoal(goalId, { state: "done", updatedAt: now });
        else this.#store.updateGoal(goalId, { updatedAt: now });
      }
    }
    return { evaluation, duplicate: false, proposal };
  }

  #decide(input: EvaluateInput): EvalDecision {
    switch (input.verdict) {
      case "verified": return input.approved ? "stop" : "escalate";
      case "contradicted": return "replan";
      case "partial":
      case "unknown":
      default: return "continue";
    }
  }
}

export function isDecision(v: unknown): v is EvalDecision {
  return typeof v === "string" && DECISIONS.includes(v as EvalDecision);
}

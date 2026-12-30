import { useEffect, useRef, useState } from "react";
import type { GoalControlAction } from "../../shared/src/index";
import { cockpit, type SessionView } from "./state";
import { GOAL_PHASE_LABEL, goalNextStepOf, goalPhaseOf, goalReasonOf } from "./goalState";
import { IconChevronRight, IconClose } from "./Icons";

/** The native Hermes goal bar, pinned above the composer. STATE only: the owner drives the goal;
 *  this control surface never schedules or invents progress. */
export function GoalBar({ v }: { v: SessionView }): JSX.Element | null {
  const goal = v.goal;
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState("");
  const [criterion, setCriterion] = useState("");
  const [confirmClear, setConfirmClear] = useState(false);
  const titleRef = useRef<HTMLInputElement | null>(null);

  const identity = goal ? `${goal.title}:${goal.createdAt ?? 0}` : "";
  useEffect(() => {
    setError("");
    setConfirmClear(false);
    setEditing(false);
  }, [identity]);
  useEffect(() => { if (editing) titleRef.current?.focus(); }, [editing]);

  if (!goal) return null;
  const phase = goalPhaseOf(goal);
  if (phase === "done") return null;
  const reason = goalReasonOf(goal, phase);
  const next = goalNextStepOf(phase);
  const pausedLike = phase === "paused" || phase === "budget" || phase === "needs_user";
  const contract = goal.contract;
  const contractRows: Array<[string, string]> = [
    ["产出", contract.outcome],
    ["验收方式", contract.verification],
    ["约束", contract.constraints],
    ["边界", contract.boundaries],
    ["提前停止", contract.stopWhen],
  ].filter(([, text]) => text.trim()) as Array<[string, string]>;

  const act = async (action: GoalControlAction, args: Record<string, unknown> = {}): Promise<boolean> => {
    if (pending) return false;
    setPending(true);
    setError("");
    try {
      await cockpit.goalControl(v.info.id, action, args);
      return true;
    } catch (e) {
      setError(String((e as Error)?.message ?? e));
      return false;
    } finally {
      setPending(false);
    }
  };
  const editArgs = (text: string): Record<string, unknown> => ({
    text,
    expected_title: goal.title,
    ...(goal.createdAt ? { expected_created_at: goal.createdAt } : {}),
  });
  const saveTitle = async (): Promise<void> => {
    const text = title.trim();
    if (!text) {
      setError("目标内容不能为空");
      return;
    }
    if (await act("goal.edit", editArgs(text))) setEditing(false);
  };
  const addCriterion = async (): Promise<void> => {
    const text = criterion.trim();
    if (!text) return;
    if (await act("subgoal.add", editArgs(text))) setCriterion("");
  };

  return (
    <div className={`goal-bar phase-${phase}`} data-goal-bar data-goal-phase={phase} data-goal-title={goal.title}>
      <div className="goal-bar-head">
        <button
          type="button"
          className="goal-head"
          aria-expanded={open}
          onClick={() => setOpen((x) => !x)}
          title={`目标 · ${goal.title}`}
        >
          <span className="goal-label">目标</span>
          <span className={`goal-badge ${phase}`}>{GOAL_PHASE_LABEL[phase]}</span>
          <span className="goal-title">{goal.title || "（无标题）"}</span>
          {goal.maxTurns > 0 ? <span className="goal-turns">{goal.turnsUsed}/{goal.maxTurns}</span> : null}
          <IconChevronRight size={11} className={`tool-chev ${open ? "open" : ""}`} />
        </button>
        <button
          type="button"
          className="goal-quick"
          data-goal-primary
          disabled={pending}
          onClick={() => void act(pausedLike ? "goal.resume" : "goal.pause")}
          title={pausedLike ? "恢复目标推进" : "暂停目标（不会重启当前执行）"}
        >
          {pausedLike ? "继续" : "暂停"}
        </button>
      </div>

      {open ? (
        <div className="goal-body">
          {reason ? <p className="goal-reason" data-goal-reason>{reason}</p> : null}
          {next ? <p className="goal-next">下一步：{next}</p> : null}
          {goal.maxTurns > 0 ? (
            <p className="goal-progress">进度：{goal.turnsUsed}/{goal.maxTurns} 回合
              {goal.lastVerdict ? ` · 上次判定：${goal.lastVerdict}` : ""}</p>
          ) : null}

          {editing ? (
            <div className="goal-edit">
              <input
                ref={titleRef}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void saveTitle(); } }}
                placeholder="目标内容"
                aria-label="编辑目标"
                disabled={pending}
              />
              <div className="goal-edit-actions">
                <button type="button" onClick={() => void saveTitle()} disabled={pending}>保存</button>
                <button type="button" onClick={() => { setEditing(false); setError(""); }} disabled={pending}>取消</button>
              </div>
            </div>
          ) : null}

          {contractRows.length ? (
            <dl className="goal-contract">
              {contractRows.map(([label, text]) => (
                <div key={label}><dt>{label}</dt><dd>{text}</dd></div>
              ))}
            </dl>
          ) : null}

          <div className="goal-criteria">
            <div className="goal-section">验收条件</div>
            {goal.subgoals.length ? (
              <ol className="goal-subgoals">
                {goal.subgoals.map((item, i) => (
                  <li key={`${i}-${item}`}>
                    <span>{item}</span>
                    <button
                      type="button"
                      className="goal-mini"
                      disabled={pending}
                      aria-label={`移除验收条件 ${i + 1}`}
                      onClick={() => void act("subgoal.remove", { index: i + 1 })}
                    >
                      <IconClose size={12} />
                    </button>
                  </li>
                ))}
              </ol>
            ) : <p className="goal-empty">暂无验收条件</p>}
            <div className="goal-add">
              <input
                value={criterion}
                onChange={(e) => setCriterion(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void addCriterion(); } }}
                placeholder="加一条验收条件"
                aria-label="新增验收条件"
                disabled={pending}
              />
              <button type="button" onClick={() => void addCriterion()} disabled={pending || !criterion.trim()}>添加</button>
            </div>
          </div>

          {goal.gates.length ? (
            <div className="goal-gates">
              <div className="goal-section">校验门</div>
              {goal.gates.map((gate, i) => (
                <div key={`${i}-${gate.command}`} className="goal-gate">
                  <code>{gate.command}</code>
                  <span>{gate.attempts}/{gate.maxRetries} 次{gate.lastExitCode !== null ? ` · exit ${gate.lastExitCode}` : ""}</span>
                </div>
              ))}
            </div>
          ) : null}

          {error ? <p className="goal-error" role="alert">{error}</p> : null}

          <div className="goal-actions">
            {phase === "waiting" ? (
              <button type="button" onClick={() => void act("goal.unwait")} disabled={pending}>取消等待</button>
            ) : null}
            <button type="button" onClick={() => { setTitle(goal.title); setEditing(true); setError(""); }} disabled={pending}>
              编辑
            </button>
            {confirmClear ? (
              <>
                <button type="button" className="danger" onClick={() => void act("goal.clear")} disabled={pending}>确认清除</button>
                <button type="button" onClick={() => setConfirmClear(false)} disabled={pending}>取消</button>
              </>
            ) : (
              <button type="button" className="danger-quiet" onClick={() => setConfirmClear(true)} disabled={pending}>
                清除目标
              </button>
            )}
          </div>
          <p className="goal-clear-note">清除目标不会删除聊天记录；完成后的最终结果会保留在对话里。</p>
        </div>
      ) : null}
    </div>
  );
}

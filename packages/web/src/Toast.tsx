// A lightweight toast (#176) in the style of the existing `.tps-chip`: one quiet line, bottom
// centre, no buttons, no stacking. It exists because a model switch has THREE truthful outcomes
// that must not be confused — applied, pending (takes effect next turn), and partial failure
// (session switched but the profile default save was refused) — and none of them fits the picker
// (which closes) or the composer's error banner (which says "failed" for the whole thing).
import { useCallback, useEffect, useRef, useState } from "react";

export type ToastTone = "ok" | "pending" | "warn" | "err";
export type ToastMsg = { id: number; text: string; tone: ToastTone };

export function useToast(): { toast: ToastMsg | null; show: (text: string, tone?: ToastTone) => void; clear: () => void } {
  const [toast, setToast] = useState<ToastMsg | null>(null);
  const timer = useRef<number | null>(null);
  const seq = useRef(0);
  useEffect(() => () => { if (timer.current) window.clearTimeout(timer.current); }, []);
  const clear = useCallback(() => {
    if (timer.current) { window.clearTimeout(timer.current); timer.current = null; }
    setToast(null);
  }, []);
  const show = useCallback((text: string, tone: ToastTone = "ok") => {
    seq.current += 1;
    setToast({ id: seq.current, text, tone });
    if (timer.current) window.clearTimeout(timer.current);
    // A warning/failure needs longer to read than a "switched" confirmation.
    timer.current = window.setTimeout(() => setToast(null), tone === "ok" ? 3600 : 6500);
  }, []);
  return { toast, show, clear };
}

export function Toast({ toast }: { toast: ToastMsg | null }): JSX.Element | null {
  if (!toast) return null;
  return (
    <div
      key={toast.id}
      className={`tps-toast ${toast.tone}`}
      role="status"
      aria-live="polite"
      data-model-toast={toast.tone}
    >
      {toast.text}
    </div>
  );
}

import { useEffect, useMemo, useRef, useState } from "react";
import { SourceLines } from "./SourceLines";
import { htmlHasNavigationScripts, htmlHasScripts, prepareRunHtml, prepareStaticHtml } from "../htmlPreview";

function newRunNonce(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
  }
}

/** HTML preview: inert sandboxed renderer by default, opt-in isolated script run.
 *
 *  Every change of file/hash remounts this component (the parent keys it), which drops the
 *  iframe and therefore ends a Run — the same happens on Source, Stop, closing the panel or
 *  replacing the file. A Run is never remembered or auto-restarted. */
export function HtmlViewer({ content, line, truncated }: {
  content: string;
  line?: number;
  truncated: boolean;
}): JSX.Element {
  const [view, setView] = useState<"preview" | "source">(line || truncated ? "source" : "preview");
  const [run, setRun] = useState(false);
  const [runNonce, setRunNonce] = useState(() => newRunNonce());
  const [confirmed, setConfirmed] = useState(false);
  const [frameKey, setFrameKey] = useState(0);
  const [notice, setNotice] = useState("");
  const loadCount = useRef(0);
  const handshakeRef = useRef(false);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const timerRef = useRef<number | null>(null);
  const runToken = useRef(0);
  const nonceRef = useRef(runNonce);
  nonceRef.current = runNonce;
  const hasScripts = useMemo(() => htmlHasScripts(content), [content]);
  const hasNavigation = useMemo(() => htmlHasNavigationScripts(content), [content]);
  const canRun = !truncated && !hasNavigation;

  useEffect(() => {
    loadCount.current = 0;
    handshakeRef.current = false;
    setConfirmed(false);
    runToken.current += 1;
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [run, frameKey]);

  // The guard in a genuine Run document posts a per-Run nonce on its load event. A document
  // that replaced the frame by navigating never has the guard, so it cannot answer. The
  // parent only shows the frame after a matching answer.
  useEffect(() => {
    const onMessage = (ev: MessageEvent): void => {
      if (ev.source !== frameRef.current?.contentWindow) return;
      const data = ev.data as { __studioHtmlReady?: unknown } | null;
      if (data && typeof data === "object" && data.__studioHtmlReady === nonceRef.current) {
        handshakeRef.current = true;
        setConfirmed(true);
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  // A line-specific link must open on that source line. If the file is incomplete there is
  // no safe preview to run — keep source visible and say why.
  useEffect(() => {
    setView(line || truncated ? "source" : "preview");
    setRun(false);
    setFrameKey((n) => n + 1);
  }, [content, line, truncated]);

  const srcDoc = useMemo(() => {
    if (truncated || view !== "preview") return "";
    return run ? prepareRunHtml(content, runNonce) : prepareStaticHtml(content);
  }, [content, run, runNonce, truncated, view]);

  const endRun = (message: string): void => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    handshakeRef.current = false;
    runToken.current += 1;
    setConfirmed(false);
    setRun(false);
    setFrameKey((n) => n + 1);
    if (message) setNotice(message);
  };
  const stopRun = (): void => {
    endRun("");
  };
  const startRun = (): void => {
    if (!canRun) return;
    const nonce = newRunNonce();
    nonceRef.current = nonce;
    setRunNonce(nonce);
    setNotice("");
    setConfirmed(false);
    handshakeRef.current = false;
    loadCount.current = 0;
    setRun(true);
    setFrameKey((n) => n + 1);
  };
  const showSource = (): void => {
    setRun(false);
    setView("source");
  };
  // A sandboxed frame cannot reach Studio, but a page that assigns location.href still asks
  // its own frame to fetch a remote document (CSP's navigate-to is not implemented in
  // Chromium). We cannot veto that request from outside, but we can refuse to keep the
  // navigated document: the genuine document answers the per-Run nonce on load, and any load
  // without an answer (or a second load) ends the Run and drops the frame immediately.
  const onFrameLoad = (): void => {
    if (!run) return;
    const token = runToken.current;
    if (handshakeRef.current) {
      handshakeRef.current = false;
      loadCount.current += 1;
      if (loadCount.current > 1) endRun("run stopped: the page tried to navigate away");
      return;
    }
    loadCount.current += 1;
    if (loadCount.current > 1) {
      endRun("run stopped: the page tried to navigate away");
      return;
    }
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      if (runToken.current !== token) return;
      if (handshakeRef.current) {
        handshakeRef.current = false;
        return;
      }
      endRun("run stopped: the page did not confirm the isolated document");
    }, 350);
  };

  return (
    <>
      <div className="file-preview-tools">
        <div className="file-view-toggle">
          <button className={`tool-tab ${view === "preview" ? "active" : ""}`} onClick={() => setView("preview")}>preview</button>
          <button className={`tool-tab ${view === "source" ? "active" : ""}`} onClick={showSource}>source</button>
        </div>
        {view === "preview" && !truncated ? (
          <div className="file-preview-actions">
            {run ? (
              <button className="tool-tab active" onClick={stopRun}>stop</button>
            ) : canRun ? (
              <button className="tool-tab" onClick={startRun}>run scripts</button>
            ) : null}
            <button className="tool-tab" onClick={() => setFrameKey((n) => n + 1)}>reload</button>
          </div>
        ) : null}
      </div>
      {view === "source" ? (
        <>
          {truncated ? (
            <div className="file-preview-note">
              this file is larger than the HTML preview limit, so only the head is shown and the preview is disabled
            </div>
          ) : null}
          <SourceLines content={content} line={line} />
        </>
      ) : truncated ? (
        <div className="file-preview-note" role="status">
          this HTML file is incomplete (only the head was read), so it cannot be previewed or run. Open the original file or download it.
        </div>
      ) : (
        <>
          <div className="file-preview-note" role="status">
            {run
              ? "scripts are running in an isolated sandbox (no Studio access, no network)"
              : hasNavigation
                ? "scripts are off in this static preview — Run is unavailable because this page's scripts can navigate the frame"
                : hasScripts
                  ? "scripts are off in this static preview — use Run scripts for the isolated interactive view"
                  : "static preview — scripts are off"}
          </div>
          {notice ? <div className="file-preview-note" role="status">{notice}</div> : null}
          <iframe
            key={`${run ? "run" : "static"}-${frameKey}`}
            ref={frameRef}
            className="file-frame file-html-frame"
            title="HTML preview"
            srcDoc={srcDoc}
            sandbox={run ? "allow-scripts" : ""}
            referrerPolicy="no-referrer"
            style={run && !confirmed ? { visibility: "hidden" } : undefined}
            onLoad={onFrameLoad}
          />
        </>
      )}
    </>
  );
}

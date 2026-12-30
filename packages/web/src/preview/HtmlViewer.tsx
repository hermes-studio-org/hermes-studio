import { useEffect, useMemo, useRef, useState } from "react";
import { SourceLines } from "./SourceLines";
import { htmlHasNavigationScripts, htmlHasScripts, prepareRunHtml, prepareStaticHtml } from "../htmlPreview";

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
  const [frameKey, setFrameKey] = useState(0);
  const [notice, setNotice] = useState("");
  const loadCount = useRef(0);
  const hasScripts = useMemo(() => htmlHasScripts(content), [content]);
  const hasNavigation = useMemo(() => htmlHasNavigationScripts(content), [content]);
  const canRun = !truncated && !hasNavigation;

  useEffect(() => {
    loadCount.current = 0;
  }, [run, frameKey]);

  // A line-specific link must open on that source line. If the file is incomplete there is
  // no safe preview to run — keep source visible and say why.
  useEffect(() => {
    setView(line || truncated ? "source" : "preview");
    setRun(false);
    setFrameKey((n) => n + 1);
  }, [content, line, truncated]);

  const srcDoc = useMemo(() => {
    if (truncated || view !== "preview") return "";
    return run ? prepareRunHtml(content) : prepareStaticHtml(content);
  }, [content, run, truncated, view]);

  const stopRun = (): void => {
    setRun(false);
    setFrameKey((n) => n + 1);
  };
  const startRun = (): void => {
    if (!canRun) return;
    setNotice("");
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
  // navigated document: a second document load in the same Run ends the Run and drops the
  // frame immediately. Link clicks and form submissions are vetoed before that.
  const onFrameLoad = (): void => {
    if (!run) return;
    loadCount.current += 1;
    if (loadCount.current > 1) {
      setRun(false);
      setFrameKey((n) => n + 1);
      setNotice("run stopped: the page tried to navigate away");
    }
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
            className="file-frame file-html-frame"
            title="HTML preview"
            srcDoc={srcDoc}
            sandbox={run ? "allow-scripts" : ""}
            referrerPolicy="no-referrer"
            onLoad={onFrameLoad}
          />
        </>
      )}
    </>
  );
}

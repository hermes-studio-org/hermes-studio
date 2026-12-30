import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { SourceLines } from "./SourceLines";

/** Remove the active/external parts of an SVG before it is shown as an image.
 *  An SVG in an <img> cannot run scripts, but it can still reference remote images/fonts;
 *  stripping those references keeps the preview local and quiet. */
export function sanitizeSvg(raw: string): string {
  const doc = new DOMParser().parseFromString(raw, "image/svg+xml");
  if (doc.querySelector("parsererror")) throw new Error("not a valid SVG document");
  doc.querySelectorAll("script, foreignObject").forEach((n) => n.remove());
  for (const el of Array.from(doc.querySelectorAll("*"))) {
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      const value = attr.value.trim();
      if (name.startsWith("on") || name === "srcdoc") {
        el.removeAttribute(attr.name);
      } else if (name === "href" || name === "xlink:href") {
        if (!value.startsWith("#") && !value.toLowerCase().startsWith("data:")) el.removeAttribute(attr.name);
      } else if (name === "style" && /url\s*\(\s*['"]?(?:https?:)?\/\//i.test(value)) {
        el.removeAttribute(attr.name);
      }
    }
  }
  for (const style of Array.from(doc.querySelectorAll("style"))) {
    style.textContent = (style.textContent || "")
      .replace(/@import[^;]+;?/gi, "")
      .replace(/url\s*\([^)]*\)/gi, (m) => (/^\s*url\s*\(\s*['"]?#/i.test(m) || /data:/i.test(m) ? m : "url()"));
  }
  const out = new XMLSerializer().serializeToString(doc.documentElement);
  return out;
}

function makeBlobUrl(svg: string): string {
  return URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
}

/** SVG / Mermaid diagram with zoom, pan and fit. The rendered SVG is shown through an
 *  <img> (no scripts, no Studio DOM access) and its source stays one click away. */
export function DiagramViewer({ content, kind, line }: {
  content: string;
  kind: "svg" | "mermaid";
  line?: number;
}): JSX.Element {
  const [view, setView] = useState<"diagram" | "source">(line ? "source" : "diagram");
  const [url, setUrl] = useState("");
  const [error, setError] = useState("");
  const [scale, setScale] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef<{ x: number; y: number; px: number; py: number } | null>(null);
  const stageRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setView(line ? "source" : "diagram");
  }, [line, content]);

  useEffect(() => {
    let alive = true;
    let objectUrl = "";
    let tempId = "";
    setError("");
    setUrl("");
    const run = async (): Promise<void> => {
      try {
        let svg = "";
        if (kind === "svg") {
          svg = sanitizeSvg(content);
        } else {
          const mermaid = (await import("mermaid")).default;
          mermaid.initialize({
            startOnLoad: false,
            securityLevel: "strict",
            theme: document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "default",
          });
          const id = `hs-mermaid-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
          tempId = id;
          const rendered = await mermaid.render(id, content);
          svg = sanitizeSvg(rendered.svg);
        }
        if (!alive) return;
        objectUrl = makeBlobUrl(svg);
        setUrl(objectUrl);
        setScale(1);
        setPan({ x: 0, y: 0 });
      } catch (e) {
        // Mermaid can leave its temporary `#d<id>` / `#<id>` node in document.body when
        // parsing fails; do not leak that node into Studio.
        if (tempId) document.querySelectorAll(`#d${tempId}, #${tempId}`).forEach((n) => n.remove());
        if (alive) setError(String((e as Error)?.message ?? e));
      }
    };
    void run();
    return () => {
      alive = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [content, kind]);

  const reset = useCallback((): void => {
    setScale(1);
    setPan({ x: 0, y: 0 });
  }, []);

  const zoom = (factor: number): void => setScale((s) => Math.min(6, Math.max(0.25, s * factor)));

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0) return;
    dragRef.current = { x: e.clientX, y: e.clientY, px: pan.x, py: pan.y };
    setDragging(true);
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };
  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>): void => {
    const d = dragRef.current;
    if (!d) return;
    setPan({ x: d.px + e.clientX - d.x, y: d.py + e.clientY - d.y });
  };
  const endDrag = (): void => {
    dragRef.current = null;
    setDragging(false);
  };

  return (
    <>
      <div className="file-preview-tools">
        <div className="file-view-toggle">
          <button className={`tool-tab ${view === "diagram" ? "active" : ""}`} onClick={() => setView("diagram")}>diagram</button>
          <button className={`tool-tab ${view === "source" ? "active" : ""}`} onClick={() => setView("source")}>source</button>
        </div>
        {view === "diagram" ? (
          <div className="file-preview-actions">
            <button className="tool-tab" aria-label="zoom out" onClick={() => zoom(1 / 1.25)}>−</button>
            <button className="tool-tab" aria-label="zoom in" onClick={() => zoom(1.25)}>+</button>
            <button className="tool-tab" onClick={reset}>fit</button>
          </div>
        ) : null}
      </div>
      {view === "source" ? (
        <SourceLines content={content} line={line} />
      ) : error ? (
        <div className="tool-error">{error}</div>
      ) : !url ? (
        <div className="tool-note">loading diagram…</div>
      ) : (
        <div
          className={`file-diagram ${dragging ? "dragging" : ""}`}
          ref={stageRef}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
        >
          <img
            className="file-diagram-img"
            src={url}
            alt={kind === "svg" ? "SVG diagram" : "Mermaid diagram"}
            draggable={false}
            style={{ transform: `translate(${pan.x}px, ${pan.y}px) scale(${scale})` }}
          />
        </div>
      )}
    </>
  );
}

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useResolvedDark } from "../theme";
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

type DiagramView = { scale: number; x: number; y: number };
type Point = { x: number; y: number };
type Phase = "loading" | "ready" | "placeholder" | "preview" | "error" | "interrupted";

const MIN_SCALE = 0.25;
const MAX_SCALE = 12;
const DRAG_THRESHOLD = 4;

function clampScale(value: number): number {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, value));
}

/** Full-screen fit: leave room for the toolbar and a little air around the diagram. */
function fitFullscreenScale(w: number, h: number): number {
  if (!w || !h) return 1;
  return clampScale(Math.min(
    Math.max(100, window.innerWidth - 64) / w,
    Math.max(100, window.innerHeight - 120) / h,
  ));
}

/** Zoom about a point expressed in stage-local coordinates (origin at the stage centre). */
function zoomView(v: DiagramView, factor: number, anchor: Point): DiagramView {
  const scale = clampScale(v.scale * factor);
  const ratio = scale / v.scale;
  return {
    scale,
    x: anchor.x * (1 - ratio) + v.x * ratio,
    y: anchor.y * (1 - ratio) + v.y * ratio,
  };
}

function centreOf(el: HTMLElement | null): Point {
  const r = el?.getBoundingClientRect();
  return r ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : { x: 0, y: 0 };
}

/** Shared zoomable stage: mouse drag, touch pinch, Mac trackpad pinch (ctrl-wheel) and, in
 *  full-screen, two-finger scroll pan. Inline plain wheel is deliberately not captured so a
 *  chat reply still scrolls normally when the pointer is over a diagram. */
function ZoomStage({
  url, alt, view, onChange, fullscreen, onOpen, onDoubleClick, onNatural,
}: {
  url: string;
  alt: string;
  view: DiagramView;
  onChange: (next: DiagramView) => void;
  fullscreen: boolean;
  onOpen?: () => void;
  onDoubleClick?: () => void;
  onNatural?: (w: number, h: number) => void;
}): JSX.Element {
  const stageRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const viewRef = useRef(view);
  viewRef.current = view;
  const pointers = useRef(new Map<number, Point>());
  const dragFrom = useRef<{ x: number; y: number; view: DiagramView } | null>(null);
  const pinch = useRef<{ distance: number; mid: Point; view: DiagramView } | null>(null);
  const moved = useRef(false);
  const suppressClick = useRef(false);
  const fitted = useRef(false);
  const [dragging, setDragging] = useState(false);
  const [nat, setNat] = useState<Point>({ x: 0, y: 0 });

  const onLoad = useCallback((): void => {
    const el = imgRef.current;
    const w = el?.naturalWidth ?? 0;
    const h = el?.naturalHeight ?? 0;
    if (w && h) setNat((prev) => (prev.x === w && prev.y === h ? prev : { x: w, y: h }));
    onNatural?.(w, h);
    if (fullscreen && w && h && !fitted.current) {
      fitted.current = true;
      onChange({ scale: fitFullscreenScale(w, h), x: 0, y: 0 });
    }
  }, [fullscreen, onChange, onNatural]);

  useEffect(() => {
    const el = imgRef.current;
    if (!el || !el.complete || !el.naturalWidth) return;
    onLoad();
  }, [onLoad]);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const onWheel = (ev: WheelEvent): void => {
      // Inline: only intercept trackpad pinch (ctrl-wheel). Plain wheel stays page scroll.
      if (!fullscreen && !ev.ctrlKey) return;
      ev.preventDefault();
      if (ev.ctrlKey) {
        const c = centreOf(stage);
        const anchor = { x: ev.clientX - c.x, y: ev.clientY - c.y };
        onChange(zoomView(viewRef.current, Math.exp(-ev.deltaY * 0.002), anchor));
      } else {
        onChange({ ...viewRef.current, x: viewRef.current.x - ev.deltaX, y: viewRef.current.y - ev.deltaY });
      }
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => stage.removeEventListener("wheel", onWheel);
  }, [fullscreen, onChange]);

  const onPointerDown = (ev: React.PointerEvent<HTMLDivElement>): void => {
    if (ev.pointerType === "mouse" && ev.button !== 0) return;
    const stage = ev.currentTarget;
    stage.setPointerCapture?.(ev.pointerId);
    pointers.current.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    moved.current = false;
    suppressClick.current = false;
    if (pointers.current.size === 1) {
      // One pointer (mouse or a single finger) drags the diagram inline as well as in the
      // full-screen reader. touch-action: none on the stage keeps the chat scroll available
      // from the space around the diagram; a tap without movement still opens full-screen.
      dragFrom.current = { x: ev.clientX, y: ev.clientY, view: viewRef.current };
      pinch.current = null;
      setDragging(true);
    } else if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      pinch.current = {
        distance: Math.max(1, Math.hypot(b.x - a.x, b.y - a.y)),
        mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
        view: viewRef.current,
      };
      dragFrom.current = null;
      setDragging(false);
      ev.preventDefault();
    } else {
      dragFrom.current = null;
      pinch.current = null;
      setDragging(false);
    }
  };

  const onPointerMove = (ev: React.PointerEvent<HTMLDivElement>): void => {
    if (!pointers.current.has(ev.pointerId)) return;
    pointers.current.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    if (pointers.current.size >= 2 && pinch.current) {
      ev.preventDefault();
      const [a, b] = [...pointers.current.values()];
      const distance = Math.max(1, Math.hypot(b.x - a.x, b.y - a.y));
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const c = centreOf(stageRef.current);
      const start = pinch.current;
      const scale = clampScale(start.view.scale * distance / start.distance);
      const ratio = scale / start.view.scale;
      onChange({
        scale,
        x: mid.x - c.x - ratio * (start.mid.x - c.x - start.view.x),
        y: mid.y - c.y - ratio * (start.mid.y - c.y - start.view.y),
      });
      moved.current = true;
      suppressClick.current = true;
      return;
    }
    const d = dragFrom.current;
    if (!d) return;
    const dx = ev.clientX - d.x;
    const dy = ev.clientY - d.y;
    if (Math.abs(dx) + Math.abs(dy) > DRAG_THRESHOLD) {
      moved.current = true;
      suppressClick.current = true;
    }
    onChange({ ...d.view, x: d.view.x + dx, y: d.view.y + dy });
  };

  const endPointer = (ev: React.PointerEvent<HTMLDivElement>): void => {
    pointers.current.delete(ev.pointerId);
    if (ev.currentTarget.hasPointerCapture?.(ev.pointerId)) ev.currentTarget.releasePointerCapture(ev.pointerId);
    if (pointers.current.size < 2) pinch.current = null;
    if (pointers.current.size === 1 && fullscreen) {
      const p = [...pointers.current.values()][0];
      dragFrom.current = p ? { x: p.x, y: p.y, view: viewRef.current } : null;
    } else {
      dragFrom.current = null;
    }
    if (pointers.current.size === 0) setDragging(false);
  };

  const onClick = (): void => {
    if (suppressClick.current || moved.current) {
      suppressClick.current = false;
      moved.current = false;
      return;
    }
    onOpen?.();
  };

  const imgStyle: React.CSSProperties = fullscreen && nat.x > 0
    // Full-screen renders the SVG at its zoomed layout size (not a CSS transform scale), so the
    // browser rasterises the vector at the readable size instead of blurring a pre-scaled bitmap.
    ? { width: nat.x * view.scale, height: nat.y * view.scale, transform: `translate(${view.x}px, ${view.y}px)` }
    : { transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` };

  return (
    <div
      className={`file-diagram ${dragging ? "dragging" : ""}${fullscreen ? " diagram-fullscreen-stage" : ""}`}
      ref={stageRef}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endPointer}
      onPointerCancel={endPointer}
      onClick={onClick}
      onDoubleClick={(ev) => { ev.preventDefault(); onDoubleClick?.(); }}
    >
      <img
        className="file-diagram-img"
        ref={imgRef}
        src={url}
        alt={alt}
        draggable={false}
        onLoad={onLoad}
        style={imgStyle}
      />
    </div>
  );
}

/** SVG / Mermaid diagram with zoom, pan, fit and (for chat blocks) a full-screen reader.
 *  The rendered SVG is shown through an <img> (no scripts, no Studio DOM access) and its
 *  source stays one click away. In chat, a closed mermaid fence is parsed immediately; an
 *  unfinished one is previewed progressively without flashing half-written parse errors. */
export function DiagramViewer({ content, kind, line, closed = true, live = false, chat = false }: {
  content: string;
  kind: "svg" | "mermaid";
  line?: number;
  closed?: boolean;
  live?: boolean;
  chat?: boolean;
}): JSX.Element {
  const [view, setView] = useState<"diagram" | "source">(line ? "source" : "diagram");
  const [url, setUrl] = useState("");
  const [error, setError] = useState("");
  const [phase, setPhase] = useState<Phase>("loading");
  const [scale, setScale] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [fullscreen, setFullscreen] = useState(false);
  const [fsView, setFsView] = useState<DiagramView>({ scale: 1, x: 0, y: 0 });
  const [fsMode, setFsMode] = useState<"diagram" | "source">("diagram");
  const [natural, setNatural] = useState<Point>({ x: 0, y: 0 });
  const noteNatural = useCallback((w: number, h: number): void => {
    setNatural((prev) => (prev.x === w && prev.y === h ? prev : { x: w, y: h }));
  }, []);
  const setInlineView = useCallback((next: DiagramView): void => {
    setScale(next.scale);
    setPan({ x: next.x, y: next.y });
  }, []);
  const overlayRef = useRef<HTMLDivElement>(null);
  const resolvedDark = useResolvedDark();
  // Mermaid's "default" theme has dark navy lines (#1f2240); using it on Studio's dark surface
  // made unstyled edges nearly invisible (#189). Resolve "system" through the OS preference too,
  // and re-render when the palette changes so an already visible diagram follows the switch.
  const mermaidTheme = resolvedDark ? "dark" : "default";
  const lastValid = useRef<{ content: string; url: string; theme: string } | null>(null);
  const ownedUrls = useRef(new Set<string>());
  const renderSeq = useRef(0);

  const dropUrl = (u: string): void => {
    if (!u) return;
    if (ownedUrls.current.delete(u)) URL.revokeObjectURL(u);
  };
  const replaceUrl = (next: string): void => {
    const prev = lastValid.current?.url;
    if (next) ownedUrls.current.add(next);
    if (prev && prev !== next) dropUrl(prev);
  };
  useEffect(() => () => {
    for (const u of ownedUrls.current) URL.revokeObjectURL(u);
    ownedUrls.current.clear();
  }, []);

  useEffect(() => {
    if (line) setView("source");
  }, [line]);

  useEffect(() => {
    if (!fullscreen) return;
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    overlayRef.current?.focus();
    const onKey = (ev: KeyboardEvent): void => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        setFullscreen(false);
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.body.style.overflow = prevOverflow;
      if (before?.isConnected) before.focus();
    };
  }, [fullscreen]);

  useEffect(() => {
    if (kind !== "svg") return;
    const token = ++renderSeq.current;
    let alive = true;
    setError("");
    setPhase("loading");
    try {
      const svg = sanitizeSvg(content);
      if (!alive || token !== renderSeq.current) return;
      const nextUrl = makeBlobUrl(svg);
      replaceUrl(nextUrl);
      setUrl(nextUrl);
      setPhase("ready");
      setScale(1);
      setPan({ x: 0, y: 0 });
    } catch (e) {
      if (!alive || token !== renderSeq.current) return;
      setUrl("");
      setError(String((e as Error)?.message ?? e));
      setPhase("error");
    }
    return () => { alive = false; };
  }, [content, kind]);

  useEffect(() => {
    if (kind !== "mermaid") return;
    const token = ++renderSeq.current;
    const source = content;
    // The fence closed on exactly the content/theme we already parsed (streaming preview → final).
    if (closed && lastValid.current?.content === source && lastValid.current.theme === mermaidTheme) {
      setError("");
      setPhase("ready");
      return;
    }
    // The reply stopped while the fence was still open: never treat the partial block as final.
    if (!closed && !live) {
      setError("");
      setPhase("interrupted");
      return;
    }
    if (!closed && !source.trim()) {
      setError("");
      setPhase("placeholder");
      return;
    }

    let alive = true;
    let tempId = "";
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const mermaid = (await import("mermaid")).default;
          mermaid.initialize({
            startOnLoad: false,
            securityLevel: "strict",
            theme: mermaidTheme,
          });
          const id = `hs-mermaid-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
          tempId = id;
          const rendered = await mermaid.render(id, source);
          const svg = sanitizeSvg(rendered.svg);
          if (!alive || token !== renderSeq.current) return;
          const next = makeBlobUrl(svg);
          replaceUrl(next);
          lastValid.current = { content: source, url: next, theme: mermaidTheme };
          setUrl(next);
          setError("");
          setPhase("ready");
        } catch (e) {
          if (tempId) document.querySelectorAll(`#d${tempId}, #${tempId}`).forEach((n) => n.remove());
          if (!alive || token !== renderSeq.current) return;
          if (closed) {
            // A finished, invalid diagram must not keep showing an older streaming preview.
            dropUrl(lastValid.current?.url ?? "");
            lastValid.current = null;
            setUrl("");
            setError(String((e as Error)?.message ?? e));
            setPhase("error");
          } else if (live) {
            setError("");
            setPhase(lastValid.current ? "preview" : "placeholder");
          } else {
            setError("");
            setPhase("interrupted");
          }
        }
      })();
    }, closed ? 0 : 140);

    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [content, kind, closed, live, mermaidTheme]);

  const reset = useCallback((): void => {
    setScale(1);
    setPan({ x: 0, y: 0 });
  }, []);
  const zoom = (factor: number): void => {
    setScale((s) => clampScale(s * factor));
  };
  const resetFs = useCallback((): void => {
    setFsView({ scale: fitFullscreenScale(natural.x, natural.y), x: 0, y: 0 });
  }, [natural]);

  const openFullscreen = (): void => {
    if (!chat || !url) return;
    setFsView({ scale: 1, x: 0, y: 0 });
    setFsMode("diagram");
    setFullscreen(true);
  };
  const toggleFsDouble = (): void => {
    if (!fullscreen) return;
    setFsView((v) => {
      const fit = fitFullscreenScale(natural.x, natural.y);
      const atFit = Math.abs(v.scale - fit) < 0.02 && Math.abs(v.x) < 1 && Math.abs(v.y) < 1;
      return atFit ? { scale: 1, x: 0, y: 0 } : { scale: fit, x: 0, y: 0 };
    });
  };

  const statusText = phase === "placeholder"
    ? "diagram is still streaming…"
    : phase === "interrupted"
      ? (url ? "generation stopped — showing the last valid preview" : "diagram stopped before it was complete — source available")
      : (!closed && live)
        ? (url ? "live preview — waiting for the closing fence" : "diagram is still streaming…")
        : (phase === "preview" ? "live preview — waiting for the closing fence" : "");
  const alt = kind === "svg" ? "SVG diagram" : "Mermaid diagram";

  const diagramBody = url && phase !== "error" ? (
    <ZoomStage
      url={url}
      alt={alt}
      view={{ scale, x: pan.x, y: pan.y }}
      onChange={setInlineView}
      fullscreen={false}
      onOpen={chat && phase !== "interrupted" ? openFullscreen : undefined}
      onNatural={noteNatural}
    />
  ) : phase === "error" ? (
    <div className="tool-error">{error}</div>
  ) : phase === "loading" ? (
    <div className="tool-note">loading diagram…</div>
  ) : null;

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
            {chat && url && phase !== "error" ? (
              <button className="tool-tab" aria-label="fullscreen diagram" title="fullscreen diagram" onClick={openFullscreen}>fullscreen</button>
            ) : null}
          </div>
        ) : null}
      </div>
      {view === "source" ? (
        <SourceLines content={content} line={line} />
      ) : (
        <>
          {statusText && (phase === "placeholder" || phase === "preview" || phase === "interrupted" || (!closed && live)) ? (
            <div className="diagram-status" role="status">{statusText}</div>
          ) : null}
          {diagramBody}
          {phase === "error" ? <div className="md-mermaid-error-note">mermaid could not render this block — source is available in the source tab</div> : null}
        </>
      )}
      {fullscreen ? createPortal(
        <div className="diagram-fullscreen" role="dialog" aria-modal="true" aria-label="diagram viewer" ref={overlayRef} tabIndex={-1}>
          <div className="file-preview-tools diagram-fullscreen-bar">
            <div className="file-view-toggle">
              <button className={`tool-tab ${fsMode === "diagram" ? "active" : ""}`} onClick={() => setFsMode("diagram")}>diagram</button>
              <button className={`tool-tab ${fsMode === "source" ? "active" : ""}`} onClick={() => setFsMode("source")}>source</button>
            </div>
            {fsMode === "diagram" ? (
              <div className="file-preview-actions">
                <button className="tool-tab" aria-label="fullscreen zoom out" onClick={() => setFsView((v) => zoomView(v, 1 / 1.25, { x: 0, y: 0 }))}>−</button>
                <button className="tool-tab" aria-label="fullscreen zoom in" onClick={() => setFsView((v) => zoomView(v, 1.25, { x: 0, y: 0 }))}>+</button>
                <button className="tool-tab" onClick={resetFs}>fit</button>
              </div>
            ) : null}
            <button className="tool-tab diagram-fullscreen-close" aria-label="close diagram viewer" onClick={() => setFullscreen(false)}>close</button>
          </div>
          {fsMode === "source" ? (
            <div className="diagram-fullscreen-source"><SourceLines content={content} line={line} /></div>
          ) : (
            <ZoomStage
              url={url}
              alt={alt}
              view={fsView}
              onChange={setFsView}
              fullscreen
              onDoubleClick={toggleFsDouble}
              onNatural={noteNatural}
            />
          )}
        </div>,
        document.body,
      ) : null}
    </>
  );
}

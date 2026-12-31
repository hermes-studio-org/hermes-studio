// One full-screen image viewer for every picture in the cockpit — a screenshot in a reply,
// an image linked from a previewed .md, or an image file opened in the workspace panel.
//
// Why it is a module-level store instead of a prop: the three callers live three components
// deep in different trees (Markdown's sanitised HTML string, FilePreview's rich body, and
// the markdown preview's dangerouslySetInnerHTML). Threading a callback through all of them
// would mean three subtly different viewers; one `openImageLightbox` call means one behaviour.
//
// The layer portals to document.body so neither the chat scroller's `overflow` nor any
// ancestor `transform` can clip it (the centre hit test in the QA sweep proves the paint).
// Keys are captured in the capture phase and stopped: the cockpit has a stack of Escape
// handlers (drawer, topology, permission dialog) and this is always the innermost layer.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";

interface LightboxImage {
  src: string;
  alt: string;
  /** "width" is long-screenshot reading: start at the top, fit to the viewport width. */
  fit?: "contain" | "width";
}

interface View {
  scale: number;
  x: number;
  y: number;
}

type Point = { x: number; y: number };

const MIN_SCALE = 0.05;
const MAX_SCALE = 12;
const ZOOM_STEP = 1.25;
/** Room kept around a fitted image so the toolbar never sits on top of it. */
const FIT_PAD_X = 64;
const FIT_PAD_Y = 120;

let current: LightboxImage | null = null;
let focusBeforeOpen: HTMLElement | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

/** Open the shared viewer. `src` may be a remote http(s) URL or a same-origin /api/fs/raw
 *  byte URL — the viewer treats both as an image source, so "open original in a new tab"
 *  points at exactly the bytes that were displayed. */
export function openImageLightbox(src: string, alt = "", options?: { fit?: "contain" | "width" }): void {
  const url = String(src ?? "").trim();
  if (!url || /^javascript:/i.test(url)) return;
  if (!current) focusBeforeOpen = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  current = { src: url, alt: String(alt ?? ""), fit: options?.fit ?? "contain" };
  emit();
}

export function closeImageLightbox(): void {
  if (!current) return;
  current = null;
  emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function snapshot(): LightboxImage | null {
  return current;
}

/** Delegated clicks for HTML the app renders as a string (Markdown replies and the markdown
 *  file preview). Images inside a real markdown link keep opening that link — only bare
 *  images get the lightbox, so link/code/table behaviour stays exactly as it was. */
export function attachImageLightbox(root: HTMLElement | null): () => void {
  if (!root) return () => undefined;
  const onClick = (ev: MouseEvent): void => {
    const hit = ev.target as HTMLElement | null;
    const longOpen = hit?.closest<HTMLButtonElement>("button.md-img-long-open");
    if (longOpen && !hit?.closest("a")) {
      ev.preventDefault();
      openImageLightbox(longOpen.dataset.lightboxSrc ?? "", longOpen.dataset.lightboxAlt ?? "", { fit: "width" });
      return;
    }
    const img = hit?.closest<HTMLImageElement>("img[data-lightbox-src]");
    if (!img || hit?.closest("a")) return;
    ev.preventDefault();
    openImageLightbox(
      img.dataset.lightboxSrc ?? img.src,
      img.dataset.lightboxAlt ?? img.alt,
      { fit: img.dataset.mdLong === "true" ? "width" : "contain" },
    );
  };
  root.addEventListener("click", onClick);
  return () => root.removeEventListener("click", onClick);
}

/** Mount once, near the app root. Nothing is added to the DOM until an image is opened. */
export function ImageLightbox(): JSX.Element | null {
  const image = useSyncExternalStore(subscribe, snapshot, snapshot);
  return image ? createPortal(<LightboxLayer image={image} />, document.body) : null;
}

function clampScale(value: number): number {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, value));
}

function fitScale(width: number, height: number): number {
  if (!width || !height) return 1;
  // Fit must live in the same coordinate space as wheel/keyboard zoom ([MIN_SCALE, MAX_SCALE]);
  // without the clamp a tiny favicon opens above MAX_SCALE and "double-click = fit" drifts.
  return clampScale(Math.min(
    Math.max(100, window.innerWidth - FIT_PAD_X) / width,
    Math.max(100, window.innerHeight - FIT_PAD_Y) / height,
  ));
}

function stageSize(): { width: number; height: number } {
  const rect = document.querySelector<HTMLElement>(".studio-lightbox-stage")?.getBoundingClientRect();
  return { width: rect?.width ?? window.innerWidth, height: rect?.height ?? Math.max(100, window.innerHeight - 54) };
}

/** Long screenshots read from the top at viewport width. A short image simply centres. */
function widthView(width: number, height: number): View {
  const s = stageSize();
  const scale = clampScale(Math.max(100, s.width - 24) / width);
  const scaledHeight = height * scale;
  const y = scaledHeight > s.height - 24 ? 12 - s.height / 2 + scaledHeight / 2 : 0;
  return { scale, x: 0, y };
}

function LightboxLayer({ image }: { image: LightboxImage }): JSX.Element {
  const rootRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const viewRef = useRef<View>({ scale: 1, x: 0, y: 0 });
  const [view, setViewState] = useState<View>(viewRef.current);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [natural, setNatural] = useState<Point>({ x: 0, y: 0 });
  const naturalRef = useRef<Point>({ x: 0, y: 0 });
  const statusRef = useRef(status);
  const [fitMode, setFitMode] = useState<"contain" | "width">(image.fit ?? "contain");
  const fitModeRef = useRef(fitMode);
  fitModeRef.current = fitMode;
  const pointers = useRef(new Map<number, Point>());
  const dragFrom = useRef<Point | null>(null);
  const pinch = useRef<{ distance: number; mid: Point; view: View } | null>(null);
  const dragged = useRef(false);
  // setPointerCapture makes the browser retarget the following `click` to the stage even when
  // the press started on the <img>. Remember the true press target so clicking the picture
  // never counts as clicking the mask (which would close the viewer on the first press).
  const downOnFigure = useRef(false);

  const setView = useCallback((next: View): void => {
    viewRef.current = next;
    setViewState(next);
  }, []);

  const zoomAt = useCallback((factor: number, anchor: Point): void => {
    if (statusRef.current !== "ready") return;
    const v = viewRef.current;
    const scale = clampScale(v.scale * factor);
    const ratio = scale / v.scale;
    // Keep the image point under `anchor` under the same screen pixel after the zoom:
    // offset' = (anchor - centre) - (scale'/scale) * (anchor - centre - offset).
    setView({
      scale,
      x: anchor.x * (1 - ratio) + v.x * ratio,
      y: anchor.y * (1 - ratio) + v.y * ratio,
    });
  }, [setView]);

  const zoomCentre = useCallback((factor: number): void => {
    zoomAt(factor, { x: 0, y: 0 });
  }, [zoomAt]);

  const resetView = useCallback((): void => {
    if (statusRef.current !== "ready") return;
    const n = naturalRef.current;
    setFitMode("contain");
    setView({ scale: fitScale(n.x, n.y), x: 0, y: 0 });
  }, [setView]);

  const fitWidth = useCallback((): void => {
    if (statusRef.current !== "ready") return;
    const n = naturalRef.current;
    setFitMode("width");
    setView(widthView(n.x, n.y));
  }, [setView]);

  const toggleFitOneToOne = useCallback((): void => {
    if (statusRef.current !== "ready") return;
    const n = naturalRef.current;
    const fit = fitScale(n.x, n.y);
    const v = viewRef.current;
    const atFit = Math.abs(v.scale - fit) < 0.02 && Math.abs(v.x) < 1 && Math.abs(v.y) < 1;
    setFitMode("contain");
    setView(atFit ? { scale: 1, x: 0, y: 0 } : { scale: fit, x: 0, y: 0 });
  }, [setView]);

  const onLoaded = useCallback((): void => {
    const el = imgRef.current;
    const w = el?.naturalWidth ?? 0;
    const h = el?.naturalHeight ?? 0;
    if (!w || !h) { setStatus("error"); statusRef.current = "error"; return; }
    naturalRef.current = { x: w, y: h };
    setNatural({ x: w, y: h });
    setStatus("ready");
    statusRef.current = "ready";
    if (image.fit === "width") {
      setFitMode("width");
      setView(widthView(w, h));
    } else {
      setFitMode("contain");
      setView({ scale: fitScale(w, h), x: 0, y: 0 });
    }
  }, [image.fit, setView]);

  // Cached images can finish before React attaches onLoad; check once on mount.
  useEffect(() => {
    const el = imgRef.current;
    if (!el || !el.complete) return;
    if (el.naturalWidth > 0 && el.naturalHeight > 0) onLoaded();
    else { setStatus("error"); statusRef.current = "error"; }
  }, [onLoaded]);

  // Native, non-passive wheel listener: React's synthetic onWheel is passive, so
  // preventDefault there would be ignored and the page behind the overlay would scroll.
  useEffect(() => {
    const stage = rootRef.current?.querySelector<HTMLElement>(".studio-lightbox-stage");
    if (!stage) return;
    const onWheel = (ev: WheelEvent): void => {
      ev.preventDefault();
      if (statusRef.current !== "ready") return;
      // Long-screenshot reading mode: two-finger scroll moves down the tall image; pinch
      // (ctrl-wheel on macOS) still zooms about the pointer.
      if (fitModeRef.current === "width" && !ev.ctrlKey) {
        const v = viewRef.current;
        setView({ scale: v.scale, x: v.x - ev.deltaX, y: v.y - ev.deltaY });
        return;
      }
      const rect = stage.getBoundingClientRect();
      zoomAt(Math.exp(-ev.deltaY * 0.0018), {
        x: ev.clientX - (rect.left + rect.width / 2),
        y: ev.clientY - (rect.top + rect.height / 2),
      });
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => stage.removeEventListener("wheel", onWheel);
  }, [zoomAt]);

  // Capture phase + stopPropagation: this layer is always innermost, so Escape must close
  // ONLY the lightbox even when a drawer / dialog below it has its own Escape handler.
  useEffect(() => {
    const onKey = (ev: KeyboardEvent): void => {
      if (ev.altKey || ev.metaKey || ev.ctrlKey) return;
      const key = ev.key;
      if (key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        closeImageLightbox();
      } else if (key === "+" || key === "=" || key === "Add") {
        ev.preventDefault(); ev.stopPropagation(); zoomCentre(ZOOM_STEP);
      } else if (key === "-" || key === "_" || key === "Subtract") {
        ev.preventDefault(); ev.stopPropagation(); zoomCentre(1 / ZOOM_STEP);
      } else if (key === "0") {
        ev.preventDefault(); ev.stopPropagation(); resetView();
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [zoomCentre, resetView]);

  // Keep the page behind the modal still, and give focus back to what opened it.
  useEffect(() => {
    const root = rootRef.current;
    root?.focus();
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previous;
      if (focusBeforeOpen?.isConnected) focusBeforeOpen.focus();
      focusBeforeOpen = null;
    };
  }, []);

  const centreOf = (): Point => {
    const rect = rootRef.current?.querySelector<HTMLElement>(".studio-lightbox-stage")?.getBoundingClientRect();
    return rect ? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 } : { x: 0, y: 0 };
  };

  const onPointerDown = (ev: React.PointerEvent<HTMLDivElement>): void => {
    if (ev.pointerType === "mouse" && ev.button !== 0) return;
    const stage = ev.currentTarget;
    stage.setPointerCapture(ev.pointerId);
    pointers.current.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    dragged.current = false;
    downOnFigure.current = Boolean((ev.target as HTMLElement).closest?.(".studio-lightbox-figure"));
    if (pointers.current.size === 1) {
      dragFrom.current = { x: ev.clientX, y: ev.clientY };
    } else if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      pinch.current = {
        distance: Math.max(1, Math.hypot(b.x - a.x, b.y - a.y)),
        mid,
        view: viewRef.current,
      };
      dragFrom.current = null;
    } else {
      dragFrom.current = null;
      pinch.current = null;
    }
  };

  const onPointerMove = (ev: React.PointerEvent<HTMLDivElement>): void => {
    if (!pointers.current.has(ev.pointerId)) return;
    pointers.current.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    if (pointers.current.size >= 2 && pinch.current) {
      const [a, b] = [...pointers.current.values()];
      const distance = Math.max(1, Math.hypot(b.x - a.x, b.y - a.y));
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const centre = centreOf();
      const start = pinch.current;
      const scale = clampScale(start.view.scale * distance / start.distance);
      const ratio = scale / start.view.scale;
      // Scale about the pinch's original midpoint AND follow the fingers' translation.
      setView({
        scale,
        x: mid.x - centre.x - ratio * (start.mid.x - centre.x - start.view.x),
        y: mid.y - centre.y - ratio * (start.mid.y - centre.y - start.view.y),
      });
      dragged.current = true;
      return;
    }
    if (!dragFrom.current) return;
    const dx = ev.clientX - dragFrom.current.x;
    const dy = ev.clientY - dragFrom.current.y;
    if (Math.abs(dx) + Math.abs(dy) > 1) dragged.current = true;
    dragFrom.current = { x: ev.clientX, y: ev.clientY };
    const v = viewRef.current;
    setView({ scale: v.scale, x: v.x + dx, y: v.y + dy });
  };

  const onPointerEnd = (ev: React.PointerEvent<HTMLDivElement>): void => {
    pointers.current.delete(ev.pointerId);
    if (ev.currentTarget.hasPointerCapture(ev.pointerId)) ev.currentTarget.releasePointerCapture(ev.pointerId);
    if (pointers.current.size < 2) pinch.current = null;
    if (pointers.current.size === 1) dragFrom.current = [...pointers.current.values()][0] ?? null;
    else dragFrom.current = null;
  };

  const onClickAway = (ev: React.MouseEvent<HTMLDivElement>): void => {
    const hit = ev.target as HTMLElement;
    const onFigure = downOnFigure.current || Boolean(hit.closest?.(".studio-lightbox-figure"));
    downOnFigure.current = false;
    if (dragged.current) { dragged.current = false; return; }
    if (hit.closest(".studio-lightbox-bar") || onFigure) return;
    closeImageLightbox();
  };

  const style: React.CSSProperties = {
    width: natural.x || undefined,
    height: natural.y || undefined,
    marginLeft: natural.x ? -natural.x / 2 : undefined,
    marginTop: natural.y ? -natural.y / 2 : undefined,
    transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`,
  };

  return (
    <div className="studio-lightbox" role="dialog" aria-modal="true" aria-label="image viewer"
      ref={rootRef} tabIndex={-1} onClick={onClickAway}>
      <div className="studio-lightbox-stage"
        onPointerDown={onPointerDown} onPointerMove={onPointerMove}
        onPointerUp={onPointerEnd} onPointerCancel={onPointerEnd}
        onDoubleClick={toggleFitOneToOne}>
        {status === "error" ? (
          <div className="studio-lightbox-error" role="alert">
            <span>couldn't load this image</span>
            <a className="studio-lightbox-action" href={image.src} target="_blank" rel="noopener noreferrer">
              open original in a new tab
            </a>
          </div>
        ) : (
          <img
            ref={imgRef}
            className={`studio-lightbox-figure ${status === "ready" ? "ready" : "loading"}`}
            src={image.src}
            alt={image.alt}
            style={style}
            draggable={false}
            onLoad={onLoaded}
            onError={() => { statusRef.current = "error"; setStatus("error"); }}
          />
        )}
      </div>
      <div className="studio-lightbox-bar">
        <span className="studio-lightbox-hint">{fitMode === "width"
          ? "scroll to read · pinch to zoom · Esc to close"
          : "scroll to zoom · drag to pan · double-click for 1:1 · Esc to close"}</span>
        <span className="studio-lightbox-spacer" />
        <button type="button" className="studio-lightbox-btn" aria-label="fit image to width" onClick={fitWidth}>fit width</button>
        <button type="button" className="studio-lightbox-btn" aria-label="fit whole image" onClick={resetView}>fit</button>
        <button type="button" className="studio-lightbox-btn" aria-label="actual size"
          onClick={() => { setFitMode("contain"); setView({ scale: 1, x: 0, y: 0 }); }}>1:1</button>
        <a className="studio-lightbox-action" href={image.src} target="_blank" rel="noopener noreferrer"
          title="open the original file in a new tab">open original in a new tab</a>
        <button type="button" className="studio-lightbox-close" aria-label="close image viewer"
          onClick={closeImageLightbox}>close</button>
      </div>
    </div>
  );
}

import { useEffect, useState } from "react";
import { parsePptx, type PptxDeck } from "./pptxParser";
import { fetchOfficeBytes, MAX_OFFICE_BYTES } from "./officeUtils";
import { PptxDeckSlide } from "./PptxDeckSlide";

/** PPTX: read-only slide preview with prev/next navigation. Slides are parsed locally and
 *  drawn with ordinary React elements (escaped text), so untrusted text cannot become
 *  Studio markup; images are embedded from the package only. */
export function PptxViewer({ path, name, size, sessionId }: {
  path: string;
  name: string;
  size: number;
  sessionId?: string;
}): JSX.Element {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [deck, setDeck] = useState<PptxDeck | null>(null);
  const [slide, setSlide] = useState(0);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError("");
    setDeck(null);
    setSlide(0);
    void (async () => {
      try {
        if (size > MAX_OFFICE_BYTES) throw new Error(`file too large for preview (${(size / 1048576).toFixed(1)} MB)`);
        const bytes = await fetchOfficeBytes(path, sessionId);
        const parsed = await parsePptx(bytes);
        if (!alive) return;
        setDeck(parsed);
      } catch (e) {
        if (alive) setError(String((e as Error)?.message ?? e));
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => { alive = false; };
  }, [path, name, size, sessionId]);

  if (loading) return <div className="tool-note">reading presentation…</div>;
  if (error) return <div className="tool-error">presentation preview unavailable: {error}</div>;
  if (!deck || !deck.slides.length) return <div className="tool-note">this presentation has no slides to preview</div>;

  const current = deck.slides[Math.min(slide, deck.slides.length - 1)];
  return (
    <>
      <div className="file-preview-tools">
        <span className="file-preview-note">slide {slide + 1} / {deck.slides.length}</span>
        <div className="file-preview-actions">
          <button className="tool-tab" aria-label="previous slide" disabled={slide <= 0} onClick={() => setSlide((s) => Math.max(0, s - 1))}>prev</button>
          <button className="tool-tab" aria-label="next slide" disabled={slide >= deck.slides.length - 1} onClick={() => setSlide((s) => Math.min(deck.slides.length - 1, s + 1))}>next</button>
        </div>
      </div>
      {deck.warnings.length ? (
        <div className="file-preview-note" role="status">preview is simplified; not rendered: {deck.warnings.join("; ")}</div>
      ) : null}
      <div className="file-pptx-viewport">
        <PptxDeckSlide slide={current} cx={deck.cx} cy={deck.cy} />
      </div>
    </>
  );
}

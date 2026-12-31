import { useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { DiagramViewer } from "./DiagramViewer";

/** Wait for the reply to settle before asking Mermaid to parse. A streaming reply re-renders
 *  Markdown on every chunk; hydrating each time would restart the diagram render (and can flash
 *  an error while a fence is still half-written). A short idle window keeps the DOM stable. */
const SETTLE_MS = 120;

/** Turn ```mermaid fenced code blocks that Markdown.tsx rendered into a `md-code[data-mermaid]`
 *  fallback into the same DiagramViewer used by file preview: zoom/pan/fit, a source tab, and
 *  the SVG-through-a-blob-<img> safety boundary.
 *
 *  The code block stays in the HTML (hidden) until this runs, so an unhydrated message still has
 *  its source; once the timer fires the diagram replaces it. `signature` is the rendered HTML (or
 *  file content) so a change tears the old roots down before mounting the new ones. */
export function useMermaidBlocks(root: { current: HTMLElement | null }, signature: string): void {
  useEffect(() => {
    const el = root.current;
    if (!el) return;
    const blocks = Array.from(el.querySelectorAll<HTMLElement>(".md-code[data-mermaid]"))
      .filter((b) => !b.closest(".md-mermaid"));
    if (!blocks.length) return;

    let alive = true;
    let roots: Root[] = [];
    const timer = window.setTimeout(() => {
      if (!alive) return;
      roots = blocks.map((block) => {
        const source = block.querySelector("code")?.textContent ?? "";
        const host = document.createElement("div");
        host.className = "md-mermaid";
        block.hidden = true;
        block.insertAdjacentElement("afterend", host);
        const chart = createRoot(host);
        chart.render(<DiagramViewer content={source} kind="mermaid" />);
        return chart;
      });
    }, SETTLE_MS);

    return () => {
      alive = false;
      window.clearTimeout(timer);
      for (const chart of roots) chart.unmount();
    };
  }, [root, signature]);
}

import { useEffect, useRef } from "react";

/** Numbered source rows shared by the text and HTML/diagram viewers. A `#L12` link starts
 *  here and the pointed line is scrolled into view/highlighted. */
export function SourceLines({ content, line }: { content: string; line?: number }): JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!line || !ref.current) return;
    const el = ref.current.querySelector<HTMLElement>(`[data-line="${line}"]`);
    el?.scrollIntoView({ block: "center" });
  }, [line, content]);
  return (
    <div className="file-source" ref={ref}>
      {content.split("\n").map((text, i) => (
        <div className={`file-line ${line === i + 1 ? "hit" : ""}`} key={`${i}-${text}`} data-line={i + 1}>
          <span className="file-ln">{i + 1}</span>
          <span className="file-lt">{text || " "}</span>
        </div>
      ))}
    </div>
  );
}

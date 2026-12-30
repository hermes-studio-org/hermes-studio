import type { PptxParagraph, PptxSlide } from "./pptxParser";

function RunText({ text }: { text: string }): JSX.Element {
  const parts = text.split("\n");
  return (
    <>
      {parts.map((part, i) => (
        <span key={i}>
          {i > 0 ? <br /> : null}
          {part}
        </span>
      ))}
    </>
  );
}

function Paragraphs({ paragraphs }: { paragraphs: PptxParagraph[] }): JSX.Element {
  return (
    <>
      {paragraphs.map((p, i) => {
        const baseSize = p.runs.find((r) => r.size)?.size || 18;
        return (
          <div
            className="pptx-paragraph"
            key={i}
            style={{
              textAlign: p.align,
              paddingLeft: p.level ? `${p.level * 1.4}em` : undefined,
              fontSize: `calc(${baseSize} * 0.1042cqw)`,
            }}
          >
            {p.bullet ? <span className="pptx-bullet">{p.bullet} </span> : null}
            {p.runs.map((r, j) => (
              <span
                key={j}
                className="pptx-run"
                style={{
                  fontWeight: r.bold ? 700 : undefined,
                  fontStyle: r.italic ? "italic" : undefined,
                  textDecoration: r.underline && r.strike ? "underline line-through" : r.underline ? "underline" : r.strike ? "line-through" : undefined,
                  fontSize: r.size ? `calc(${r.size} * 0.1042cqw)` : undefined,
                  color: r.color,
                }}
              >
                <RunText text={r.text} />
              </span>
            ))}
          </div>
        );
      })}
    </>
  );
}

/** One slide, absolutely positioned in slide-percentage coordinates. The slide is a CSS
 *  container so font sizes in points scale with the available width (1pt = 1/960 of the
 *  logical 16:9 slide width, matching PowerPoint's 13.333in canvas). */
export function PptxDeckSlide({ slide, cx, cy }: { slide: PptxSlide; cx: number; cy: number }): JSX.Element {
  return (
    <div
      className="pptx-slide"
      style={{
        aspectRatio: `${cx} / ${cy}`,
        background: slide.background || "#ffffff",
      }}
      data-slide
    >
      {slide.backgroundImage ? (
        <img className="pptx-bg" src={slide.backgroundImage} alt="" draggable={false} />
      ) : null}
      {slide.elements.map((el, i) => {
        const box = {
          left: `${el.x * 100}%`,
          top: `${el.y * 100}%`,
          width: `${el.w * 100}%`,
          height: `${el.h * 100}%`,
        };
        if (el.kind === "text") {
          return (
            <div
              key={i}
              className="pptx-element pptx-text"
              style={{
                ...box,
                background: el.fill,
                justifyContent: el.anchor === "ctr" ? "center" : el.anchor === "b" ? "flex-end" : "flex-start",
              }}
            >
              <Paragraphs paragraphs={el.paragraphs} />
            </div>
          );
        }
        if (el.kind === "box") {
          return <div key={i} className="pptx-element pptx-box" style={{ ...box, background: el.fill }} />;
        }
        if (el.kind === "image") {
          return (
            <img
              key={i}
              className="pptx-element pptx-image"
              style={box}
              src={el.src}
              alt={el.alt || "slide image"}
              draggable={false}
            />
          );
        }
        return (
          <div key={i} className="pptx-element pptx-table-wrap" style={box}>
            <table className="file-table pptx-table">
              <colgroup>
                {el.colWidths.map((w, c) => <col key={c} style={{ width: `${w * 100}%` }} />)}
              </colgroup>
              <tbody>
                {el.rows.map((row, r) => (
                  <tr key={r}>
                    {el.colWidths.map((_, c) => <td key={c}>{row[c] ?? ""}</td>)}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      })}
    </div>
  );
}

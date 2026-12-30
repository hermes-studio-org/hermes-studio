import { useEffect, useMemo, useState } from "react";
import { SourceLines } from "./SourceLines";
import { parseDelimited, widestRow } from "../previewUtils";

const MAX_ROWS = 2000;
const MAX_COLS = 200;

/** CSV/TSV: a real table by default, with the source one click away. Quoted delimiters,
 *  escaped quotes, multiline cells and Unicode are handled by parseDelimited. Rows and
 *  columns are capped so a large export cannot lock up the panel. */
export function CsvViewer({ content, delimiter, line, fileTruncated }: {
  content: string;
  delimiter: "," | "\t";
  line?: number;
  fileTruncated: boolean;
}): JSX.Element {
  const [view, setView] = useState<"table" | "source">(line ? "source" : "table");
  const parsed = useMemo(
    () => parseDelimited(content, delimiter, { maxRows: MAX_ROWS + 1, maxCols: MAX_COLS }),
    [content, delimiter],
  );
  useEffect(() => {
    setView(line ? "source" : "table");
  }, [line, content]);

  const rows = parsed.rows.slice(0, MAX_ROWS + 1);
  const cols = Math.min(MAX_COLS, widestRow(rows) || 1);
  const [header, ...body] = rows;
  const truncated = parsed.truncatedRows || parsed.truncatedCols || fileTruncated;

  return (
    <>
      <div className="file-preview-tools">
        <div className="file-view-toggle">
          <button className={`tool-tab ${view === "table" ? "active" : ""}`} onClick={() => setView("table")}>table</button>
          <button className={`tool-tab ${view === "source" ? "active" : ""}`} onClick={() => setView("source")}>source</button>
        </div>
      </div>
      {view === "source" ? (
        <SourceLines content={content} line={line} />
      ) : rows.length === 0 ? (
        <div className="tool-note">this file has no rows</div>
      ) : (
        <>
          {truncated ? (
            <div className="file-preview-note" role="status">
              {fileTruncated ? "the file was larger than the preview read limit; " : ""}
              showing {body.length} row{body.length === 1 ? "" : "s"}
              {parsed.truncatedCols ? ` and the first ${MAX_COLS} columns` : ""}
            </div>
          ) : null}
          <div className="file-table-wrap">
            <table className="file-table">
              <thead>
                <tr>
                  {Array.from({ length: cols }, (_, i) => (
                    <th key={i}>{header?.[i] ?? ""}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {body.map((row, r) => (
                  <tr key={r}>
                    {Array.from({ length: cols }, (_, c) => (
                      <td key={c}>{row[c] ?? ""}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </>
  );
}

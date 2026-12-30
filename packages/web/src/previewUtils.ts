// Pure helpers for the file-preview viewers. Kept free of React/DOM imports so the QA
// unit suite can exercise CSV parsing without a browser.

export interface DelimitedTable {
  rows: string[][];
  /** More rows existed past `maxRows`; the preview says so instead of pretending this is all. */
  truncatedRows: boolean;
  /** At least one row had more than `maxCols` fields. */
  truncatedCols: boolean;
}

/**
 * RFC-4180-style delimited text parser.
 *
 * Handles quoted fields, `""` escapes, delimiters and newlines INSIDE quotes, CRLF/LF/CR
 * line endings, a UTF-8 BOM, and Unicode unchanged. Rows/columns are bounded so a huge
 * pasted CSV cannot turn into an unbounded table in the DOM.
 */
export function parseDelimited(
  input: string,
  delimiter: string,
  opts: { maxRows?: number; maxCols?: number } = {},
): DelimitedTable {
  const maxRows = Math.max(1, opts.maxRows ?? 2000);
  const maxCols = Math.max(1, opts.maxCols ?? 200);
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let truncatedRows = false;
  let truncatedCols = false;
  let rowStarted = false;

  const pushField = (): void => {
    if (row.length < maxCols) row.push(field);
    else truncatedCols = true;
    field = "";
  };
  const pushRow = (): void => {
    pushField();
    if (rows.length < maxRows) rows.push(row);
    else truncatedRows = true;
    row = [];
    rowStarted = false;
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === "\"") {
        if (text[i + 1] === "\"") {
          field += "\"";
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === "\"" && field === "") {
      inQuotes = true;
      rowStarted = true;
    } else if (ch === delimiter) {
      rowStarted = true;
      pushField();
    } else if (ch === "\n") {
      if (rowStarted || field !== "" || row.length > 0) pushRow();
    } else if (ch === "\r") {
      if (text[i + 1] === "\n") i += 1;
      if (rowStarted || field !== "" || row.length > 0) pushRow();
    } else {
      field += ch;
      rowStarted = true;
    }
  }
  // A trailing newline already closed the last row; only flush when text remains.
  if (rowStarted || field !== "" || row.length > 0) pushRow();
  return { rows, truncatedRows, truncatedCols };
}

/** Number of columns in the widest row (bounded by the parser). */
export function widestRow(rows: string[][]): number {
  let n = 0;
  for (const row of rows) n = Math.max(n, row.length);
  return n;
}

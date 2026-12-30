import { useEffect, useMemo, useRef, useState } from "react";
import { checkZipBounds, fetchOfficeBytes, MAX_OFFICE_BYTES } from "./officeUtils";

const MAX_ROWS = 500;
const MAX_COLS = 100;
const MAX_SHEETS = 50;

type Sheet = { name: string; rows: string[][]; truncatedRows: boolean; truncatedCols: boolean; hasFormula: boolean };

/** XLSX: choose a sheet and inspect cached values. Formulas are never executed; the
 *  workbook is parsed locally, and the rendered grid is capped. */
export function XlsxViewer({ path, name, size, sessionId }: {
  path: string;
  name: string;
  size: number;
  sessionId?: string;
}): JSX.Element {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [workbook, setWorkbook] = useState<{ wb: any; names: string[]; total: number; utils: any } | null>(null);
  const [active, setActive] = useState("");
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    setLoading(true);
    setError("");
    setWorkbook(null);
    setActive("");
    void (async () => {
      try {
        if (size > MAX_OFFICE_BYTES) throw new Error(`file too large for preview (${(size / 1048576).toFixed(1)} MB)`);
        const bytes = await fetchOfficeBytes(path, sessionId);
        if (!name.toLowerCase().endsWith(".xls")) await checkZipBounds(bytes);
        const XLSX = await import("xlsx-republish");
        const wb = XLSX.read(new Uint8Array(bytes), { type: "array", cellHTML: false });
        if (!mounted.current) return;
        const allNames = wb.SheetNames || [];
        const names = allNames.slice(0, MAX_SHEETS);
        if (!names.length) throw new Error("this workbook has no sheets");
        setWorkbook({ wb, names, total: allNames.length, utils: XLSX.utils });
        setActive(names[0]);
      } catch (e) {
        if (mounted.current) setError(String((e as Error)?.message ?? e));
      } finally {
        if (mounted.current) setLoading(false);
      }
    })();
    return () => { mounted.current = false; };
  }, [path, name, size, sessionId]);

  const sheet: Sheet | null = useMemo(() => {
    if (!workbook || !active) return null;
    try {
      const ws = workbook.wb.Sheets[active];
      if (!ws || !ws["!ref"]) return { name: active, rows: [], truncatedRows: false, truncatedCols: false, hasFormula: false };
      // Read cell values directly so a formula cell contributes its cached value, never an
      // evaluated formula, and so the loop itself is bounded.
      const XLSX = workbook.utils;
      const range = XLSX.decode_range(ws["!ref"]);
      const endR = Math.min(range.e.r, range.s.r + MAX_ROWS);
      const endC = Math.min(range.e.c, range.s.c + MAX_COLS);
      const rows: string[][] = [];
      let hasFormula = false;
      for (let r = range.s.r; r <= endR; r += 1) {
        const row: string[] = [];
        for (let c = range.s.c; c <= endC; c += 1) {
          const cell = ws[XLSX.encode_cell({ r, c })];
          if (cell?.f) hasFormula = true;
          if (!cell) row.push("");
          else if (cell.w != null) row.push(String(cell.w));
          else if (cell.v == null) row.push("");
          else row.push(String(cell.v));
        }
        rows.push(row);
      }
      return {
        name: active, rows, hasFormula,
        truncatedRows: endR < range.e.r,
        truncatedCols: endC < range.e.c,
      };
    } catch {
      return null;
    }
  }, [workbook, active]);

  if (loading) return <div className="tool-note">reading spreadsheet…</div>;
  if (error) return <div className="tool-error">spreadsheet preview unavailable: {error}</div>;
  if (!workbook) return <div className="tool-note">no spreadsheet data</div>;

  const [header, ...body] = sheet?.rows ?? [];
  return (
    <>
      <div className="file-preview-tools">
        {workbook.names.length > 1 ? (
          <label className="file-sheet-picker">
            sheet
            <select value={active} onChange={(e) => setActive(e.target.value)} aria-label="select sheet">
              {workbook.names.map((n) => <option key={n} value={n}>{n}</option>)}
            </select>
          </label>
        ) : (
          <span className="file-preview-note">sheet: {active}</span>
        )}
      </div>
      <div className="file-preview-note" role="status">
        formulas are not executed; cached values are shown
        {sheet?.hasFormula ? " (this sheet contains formulas)" : ""}
        {sheet?.truncatedRows ? ` · showing the first ${Math.max(0, sheet.rows.length - 1)} data rows` : ""}
        {sheet?.truncatedCols ? ` · first ${Math.max(0, (header?.length ?? 0))} columns` : ""}
        {workbook.total > workbook.names.length ? ` · first ${MAX_SHEETS} of ${workbook.total} sheets` : ""}
      </div>
      {!sheet || sheet.rows.length === 0 ? (
        <div className="tool-note">this sheet is empty</div>
      ) : (
        <div className="file-table-wrap">
          <table className="file-table file-xlsx">
            <thead>
              <tr>
                {(header ?? []).map((cell, i) => <th key={i}>{cell}</th>)}
              </tr>
            </thead>
            <tbody>
              {body.map((row, r) => (
                <tr key={r}>
                  {(header ?? []).map((_, c) => <td key={c}>{row[c] ?? ""}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

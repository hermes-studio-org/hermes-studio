// Unit checks for the pure CSV/TSV parser used by the file-preview table.
// Run: npx tsx scripts/qa/file-preview-units.mts
import { parseDelimited, widestRow } from "../../packages/web/src/previewUtils";

let pass = 0;
let fail = 0;
function check(ok: boolean, what: string, detail = ""): void {
  if (ok) { pass += 1; console.log(`  ok   ${what}${detail ? `  — ${detail}` : ""}`); }
  else { fail += 1; console.log(`  FAIL ${what}${detail ? `  — ${detail}` : ""}`); }
}
const show = (v: unknown) => JSON.stringify(v);

console.log("== CSV parser ==");
const basic = parseDelimited("a,b\n1,2\n", ",");
check(show(basic.rows) === show([["a", "b"], ["1", "2"]]), "plain rows, trailing newline ignored", show(basic.rows));
const quoted = parseDelimited('店铺,商品\n杭州店,"苹果, 红富士"\n', ",");
check(quoted.rows[1][1] === "苹果, 红富士", "delimiter inside quoted field stays in the cell", show(quoted.rows));
const escaped = parseDelimited('a,b\n"say ""hi""",x\n', ",");
check(escaped.rows[1][0] === 'say "hi"', "doubled quotes unescape", show(escaped.rows));
const multiline = parseDelimited('a,b\n"line1\nline2",x\n', ",");
check(multiline.rows.length === 2 && multiline.rows[1][0] === "line1\nline2", "newline inside quotes stays in one cell", show(multiline.rows));
const crlf = parseDelimited("a,b\r\n1,2\r\n", ",");
check(show(crlf.rows) === show([["a", "b"], ["1", "2"]]), "CRLF rows parse once", show(crlf.rows));
const bom = parseDelimited("\uFEFF 店,值\n甲,1\n", ",");
check(bom.rows[0][0] === " 店" && bom.rows[0][1] === "值", "UTF-8 BOM is stripped, Unicode kept", show(bom.rows[0]));
const emptyQuoted = parseDelimited('""', ",");
check(show(emptyQuoted.rows) === show([[""]]), "a lone empty quoted field is one row", show(emptyQuoted.rows));
const trailingEmpty = parseDelimited("a,b\n", ",");
check(show(trailingEmpty.rows) === show([["a", "b"]]), "trailing newline does not add a phantom row", show(trailingEmpty.rows));
const tsv = parseDelimited("a\tb\n1\t2\n", "\t");
check(tsv.rows[1][1] === "2", "TSV uses tab delimiter", show(tsv.rows));
const limited = parseDelimited("a,b\n1,2\n3,4\n5,6\n", ",", { maxRows: 2, maxCols: 2 });
check(limited.rows.length === 2 && limited.truncatedRows, "row cap is reported", show({ rows: limited.rows.length, truncatedRows: limited.truncatedRows }));
const cols = parseDelimited("a,b,c\n1,2,3\n", ",", { maxRows: 5, maxCols: 2 });
check(cols.rows[0].length === 2 && cols.truncatedCols, "column cap is reported", show({ cols: cols.rows[0], truncatedCols: cols.truncatedCols }));
check(widestRow([["a"], ["a", "b", "c"], []]) === 3, "widestRow counts the widest row");

console.log(`\n${pass} ok, ${fail} failed`);
process.exit(fail ? 1 : 0);

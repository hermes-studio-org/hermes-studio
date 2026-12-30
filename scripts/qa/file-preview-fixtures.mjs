// Fixture generator for the #184/#185 file-preview sweep. Everything is written to a
// throwaway directory; no external converter or network is involved.
import fs from "node:fs";
import path from "node:path";
import JSZip from "jszip";
import * as XLSX from "xlsx-republish";

const PNG_1x1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZQmcAAAAASUVORK5CYII=",
  "base64",
);

const CONTENT_TYPES_RELS =
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  '<Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/>';

function zipFile(zip, name, content) {
  zip.file(name, content);
}

async function writeDocx(dest) {
  const zip = new JSZip();
  zipFile(zip, "[Content_Types].xml",
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    CONTENT_TYPES_RELS +
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
    '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
    "</Types>");
  zipFile(zip, "_rels/.rels",
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
    "</Relationships>");
  zipFile(zip, "word/_rels/document.xml.rels",
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
    "</Relationships>");
  zipFile(zip, "word/styles.xml",
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    '<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:rPr><w:b/><w:sz w:val="36"/></w:rPr></w:style>' +
    "</w:styles>");
  const cell = (text) =>
    `<w:tc><w:tcPr><w:tcW w:w="4000" w:type="dxa"/></w:tcPr><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:tc>`;
  zipFile(zip, "word/document.xml",
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ' +
    'xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">' +
    "<w:body>" +
    '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>季度报告</w:t></w:r></w:p>' +
    '<w:p><w:r><w:t>第一页：带</w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>粗体</w:t></w:r><w:r><w:t>和表格。</w:t></w:r></w:p>' +
    `<w:tbl><w:tblPr><w:tblW w:w="8000" w:type="dxa"/></w:tblPr><w:tblGrid><w:gridCol w:w="4000"/><w:gridCol w:w="4000"/></w:tblGrid>` +
    `<w:tr>${cell("项目")}${cell("数值")}</w:tr><w:tr>${cell("收入")}${cell("120 万")}</w:tr></w:tbl>` +
    '<w:p><w:r><w:br w:type="page"/></w:r></w:p>' +
    '<w:p><w:r><w:t>第二页：图表与公式</w:t></w:r></w:p>' +
    '<w:p><w:r><w:t>公式：</w:t></w:r><m:oMath><m:r><m:t>x=1</m:t></m:r></m:oMath></w:p>' +
    '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr>' +
    "</w:body></w:document>");
  fs.writeFileSync(dest, await zip.generateAsync({ type: "nodebuffer" }));
}

async function writePptx(dest) {
  const zip = new JSZip();
  zipFile(zip, "[Content_Types].xml",
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    CONTENT_TYPES_RELS +
    '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>' +
    '<Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>' +
    '<Override PartName="/ppt/slides/slide2.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>' +
    "</Types>");
  zipFile(zip, "_rels/.rels",
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>' +
    "</Relationships>");
  zipFile(zip, "ppt/_rels/presentation.xml.rels",
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>' +
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>' +
    "</Relationships>");
  zipFile(zip, "ppt/presentation.xml",
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
    'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">' +
    '<p:sldIdLst><p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst>' +
    '<p:sldSz cx="12192000" cy="6858000" type="screen16x9"/>' +
    "</p:presentation>");
  zipFile(zip, "ppt/slides/_rels/slide1.xml.rels",
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image1.png"/>' +
    "</Relationships>");
  zipFile(zip, "ppt/media/image1.png", PNG_1x1);
  const ns = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
  const sp = (id, name, x, y, w, h, paragraphs, ph) =>
    `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr/><p:nvPr>${ph || ""}</p:nvPr></p:nvSpPr>` +
    `<p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${w}" cy="${h}"/></a:xfrm></p:spPr>` +
    `<p:txBody><a:bodyPr/><a:lstStyle/>${paragraphs}</p:txBody></p:sp>`;
  const para = (text, size, opts = {}) =>
    `<a:p><a:pPr algn="${opts.align || "l"}">${opts.bullet ? '<a:buChar char="•"/>' : ""}</a:pPr>` +
    `<a:r><a:rPr lang="zh-CN" sz="${size}" b="${opts.bold ? 1 : 0}"><a:solidFill><a:srgbClr val="${opts.color || "17324D"}"/></a:solidFill></a:rPr><a:t>${text}</a:t></a:r></a:p>`;
  zipFile(zip, "ppt/slides/slide1.xml",
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    `<p:sld ${ns}><p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="F3F7FF"/></a:solidFill></p:bgPr></p:bg><p:spTree>` +
    '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>' +
    sp(2, "Title", 609600, 365760, 10972800, 914400, para("季度汇报", 3200, { bold: true, color: "0B5CAB" })) +
    sp(3, "Body", 914400, 1828800, 8229600, 2743200,
      para("第一点：收入增长", 2000, { bullet: true }) +
      para("Second point: margin ↑", 1800, { bullet: true }) +
      para("粗体 &amp; &lt;不是标签&gt;", 1600, { bold: true })) +
    '<p:pic><p:nvPicPr><p:cNvPr id="4" name="Logo"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>' +
    '<p:blipFill><a:blip r:embed="rId1"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>' +
    '<p:spPr><a:xfrm><a:off x="10058400" y="457200"/><a:ext cx="914400" cy="914400"/></a:xfrm></p:spPr></p:pic>' +
    '<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="5" name="Table"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>' +
    '<p:xfrm><a:off x="914400" y="4800600"/><a:ext cx="6400800" cy="1371600"/></p:xfrm>' +
    '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl>' +
    '<a:tblGrid><a:gridCol w="3200400"/><a:gridCol w="3200400"/></a:tblGrid>' +
    '<a:tr h="457200"><a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>指标</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc>' +
    '<a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>数值</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc></a:tr>' +
    '<a:tr h="457200"><a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>收入</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc>' +
    '<a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>120 万</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc></a:tr>' +
    "</a:tbl></a:graphicData></a:graphic></p:graphicFrame>" +
    "</p:spTree></p:cSld></p:sld>");
  zipFile(zip, "ppt/slides/slide2.xml",
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    `<p:sld ${ns}><p:cSld><p:spTree>` +
    '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>' +
    sp(2, "Title", 609600, 365760, 10972800, 914400, para("第二页：图表与动画", 3200, { bold: true, color: "0B5CAB" })) +
    sp(3, "Body", 914400, 1828800, 10000000, 2743200, para("幻灯片导航与警告", 2000, { bullet: true })) +
    '<p:timing><p:tnLst/></p:timing>' +
    '<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="4" name="Chart"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>' +
    '<p:xfrm><a:off x="914400" y="4572000"/><a:ext cx="6400800" cy="1371600"/></p:xfrm>' +
    '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" r:id="rId1"/></a:graphicData></a:graphic></p:graphicFrame>' +
    "</p:spTree></p:cSld></p:sld>");
  fs.writeFileSync(dest, await zip.generateAsync({ type: "nodebuffer" }));
}

function writeXlsx(dest) {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([["商品", "单价", "数量", "合计"], ["苹果", 5, 3, "=B2*C2"], ["香蕉", 2, 7, "=B3*C3"]]);
  // SheetJS writes a formula without a cached value; give the formula cells explicit cached
  // results that deliberately differ from what evaluation would compute, so the preview
  // proves it reads cached values rather than evaluating formulas.
  ws.D2 = { t: "n", v: 15, f: "1+1" };
  ws.D3 = { t: "n", v: 14, f: "2+2" };
  ws["!ref"] = "A1:D3";
  XLSX.utils.book_append_sheet(wb, ws, "销售");
  const second = XLSX.utils.aoa_to_sheet([["地区", "门店"], ["杭州", 3], ["上海", 5]]);
  XLSX.utils.book_append_sheet(wb, second, "门店");
  const out = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
  fs.writeFileSync(dest, Buffer.from(out));
}

export async function makePreviewFixtures(dir) {
  fs.mkdirSync(dir, { recursive: true });
  await writeDocx(path.join(dir, "季度报告.docx"));
  await writePptx(path.join(dir, "演示文稿.pptx"));
  writeXlsx(path.join(dir, "销售表.xlsx"));
  fs.writeFileSync(path.join(dir, "corrupt.xlsx"), "this is not an xlsx archive");
  fs.writeFileSync(path.join(dir, "corrupt.docx"), "this is not a docx archive");
  fs.writeFileSync(path.join(dir, "corrupt.pptx"), "this is not a pptx archive");
  fs.writeFileSync(path.join(dir, "legacy.doc"), "legacy binary placeholder");
  fs.writeFileSync(path.join(dir, "huge.xlsx"), Buffer.alloc(21 * 1024 * 1024));
  // >2 MB of HTML: the client asks the server for 2 MB and the answer is marked truncated.
  fs.writeFileSync(path.join(dir, "big.html"), "<!doctype html><title>big</title><p>" + "长".repeat(750000) + "</p>");
  fs.writeFileSync(path.join(dir, "big.csv"), "n,v\n" + Array.from({ length: 2100 }, (_, i) => `${i},${i * 2}`).join("\n") + "\n");

  fs.writeFileSync(path.join(dir, "销售 数据.csv"),
    '店铺,商品,数量,备注\n杭州店,"苹果, 红富士",12,"含 ""引号"" 与换行\n第二行"\n上海店,香蕉,3,正常\n深圳店,咖啡豆,8,特殊字符：é ñ 日本\n');
  fs.writeFileSync(path.join(dir, "diagram.svg"),
    '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="140" viewBox="0 0 320 140">\n' +
    '  <script>window.__svg_ran = true;</script>\n' +
    '  <style>.box { fill: #0b5cab; } text { font-size: 14px; fill: white; }</style>\n' +
    '  <rect class="box" x="10" y="20" width="300" height="100" rx="8"/>\n' +
    '  <text x="25" y="65">SVG 图形 — 中文</text>\n' +
    '  <image href="https://example.com/remote.png" width="10" height="10"/>\n' +
    "</svg>\n");
  fs.writeFileSync(path.join(dir, "flow.mmd"), "flowchart TD\n  A[开始] --> B{检查}\n  B -->|通过| C[完成]\n  B -->|重试| A\n");
  fs.writeFileSync(path.join(dir, "nav.html"),
    "<!doctype html><html><body><p id=s>nav test</p><script>\n" +
    "setTimeout(function () { location.href = 'https://example.com/'; }, 250);\n" +
    "</script></body></html>\n");
  fs.writeFileSync(path.join(dir, "attr.html"),
    "<!doctype html><html data-a=\"<head>\"><head data-x=\">\"><title>attr</title></head>" +
    "<body><p id=\"probe\">static</p><script>\n" +
    "document.getElementById('probe').textContent = 'ran';\n" +
    "</script></body></html>\n");
  fs.writeFileSync(path.join(dir, "obf.html"),
    "<!doctype html><body><p>obf test</p><script>\n" +
    "document.defaultView['loc' + 'ation'] = 'https://example.com/';\n" +
    "</script></body></html>\n");
  fs.writeFileSync(path.join(dir, "fake.svgz"),
    "<svg xmlns=\"http://www.w3.org/2000/svg\"><script>alert(1)</script></svg>\n");
  fs.writeFileSync(path.join(dir, "chart.html"), `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>Quarterly report</title>
<style>
  body { font-family: -apple-system, "Helvetica Neue", sans-serif; margin: 24px; background: #eef4ff; color: #17324d; }
  h1 { color: #0b5cab; border-bottom: 3px solid #0b5cab; padding-bottom: 6px; }
  .card { background: #fff; border: 1px solid #b9d3ef; border-radius: 8px; padding: 12px; margin-top: 12px; }
  #status { font-weight: 700; color: #b45309; }
  .hard { background: #0b5cab; color: #fff; border: 0; border-radius: 4px; padding: 6px 12px; }
</style>
</head>
<body>
  <h1>Quarterly report</h1>
  <p>Styled local page — no network.</p>
  <div class="card">status: <span id="status">static</span> · parent: <span id="probe">not-run</span></div>
  <div id="chart"></div>
  <div class="card">
    <button class="hard" id="inc" type="button">count</button>
    count: <span id="count">0</span>
  </div>
  <p><a id="escape" href="https://example.com/">external link</a></p>
  <form action="https://example.com/post" method="get"><button id="submit" type="submit">submit</button></form>
  <img src="https://example.com/remote.png" alt="remote image" width="20" height="20">
  <script>
    (function () {
      var parentState = 'not-run';
      try {
        var d = window.parent.document;
        parentState = d ? 'leaked' : 'no-parent-doc';
      } catch (e) {
        parentState = 'blocked';
      }
      document.getElementById('probe').textContent = parentState;
      document.getElementById('status').textContent = 'scripted';
      var chart = document.getElementById('chart');
      var svg = '<svg id="chart-svg" xmlns="http://www.w3.org/2000/svg" width="260" height="130" viewBox="0 0 260 130">';
      svg += '<rect x="0" y="0" width="260" height="130" fill="#ffffff" stroke="#b9d3ef"/>';
      var vals = [40, 75, 55, 95];
      for (var i = 0; i < vals.length; i += 1) {
        var h = vals[i];
        svg += '<rect x="' + (20 + i * 55) + '" y="' + (115 - h) + '" width="36" height="' + h + '" fill="#0b5cab"/>';
        svg += '<text x="' + (26 + i * 55) + '" y="126" font-size="10" fill="#17324d">Q' + (i + 1) + '</text>';
      }
      svg += '</svg>';
      chart.innerHTML = svg;
      var n = 0;
      document.getElementById('inc').addEventListener('click', function () {
        n += 1;
        document.getElementById('count').textContent = String(n);
      });
      fetch('http://127.0.0.1:8901/api/health').then(function (r) {
        document.getElementById('probe').textContent = 'network-' + r.status;
      }).catch(function () {
        document.getElementById('probe').textContent = 'network-blocked';
      });
    })();
  </script>
</body>
</html>
`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  const dir = process.argv[2] || "/tmp/agentus-qa-preview";
  await makePreviewFixtures(dir);
  console.log(`fixtures → ${dir}`);
}

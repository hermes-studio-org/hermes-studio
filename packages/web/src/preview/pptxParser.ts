import { openOfficeZip } from "./officeUtils";

export interface PptxRun {
  text: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  size?: number;
  color?: string;
}
export interface PptxParagraph {
  runs: PptxRun[];
  align?: "left" | "center" | "right" | "justify";
  level?: number;
  bullet?: string;
}
export interface PptxRect { x: number; y: number; w: number; h: number }
export interface PptxTextEl extends PptxRect {
  kind: "text";
  paragraphs: PptxParagraph[];
  anchor?: string;
  fill?: string;
}
export interface PptxImageEl extends PptxRect {
  kind: "image";
  src: string;
  alt?: string;
}
export interface PptxTableEl extends PptxRect {
  kind: "table";
  rows: string[][];
  colWidths: number[];
}
export interface PptxBoxEl extends PptxRect {
  kind: "box";
  fill?: string;
}
export type PptxElement = PptxTextEl | PptxImageEl | PptxTableEl | PptxBoxEl;
export interface PptxSlide {
  elements: PptxElement[];
  background?: string;
  backgroundImage?: string;
}
export interface PptxDeck {
  cx: number;
  cy: number;
  slides: PptxSlide[];
  warnings: string[];
  truncated: boolean;
}

const MAX_SLIDES = 100;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_IMAGE_TOTAL = 24 * 1024 * 1024;

type Mapper = (x: number, y: number, w: number, h: number) => PptxRect;

function parseXml(text: string, label: string): Document {
  const doc = new DOMParser().parseFromString(text, "application/xml");
  if (doc.querySelector("parsererror")) throw new Error(`invalid ${label} XML`);
  return doc;
}

function kids(el: Element): Element[] {
  return Array.from(el.children);
}

function child(el: Element | null | undefined, local: string): Element | null {
  if (!el) return null;
  for (const k of kids(el)) if (k.localName === local) return k;
  return null;
}

function childrenOf(el: Element | null | undefined, local: string): Element[] {
  if (!el) return [];
  return kids(el).filter((k) => k.localName === local);
}

function descendant(el: Element | null | undefined, local: string): Element | null {
  if (!el) return null;
  const list = el.getElementsByTagName("*");
  for (const k of Array.from(list)) if (k.localName === local) return k;
  return null;
}

function rId(el: Element, name = "embed"): string {
  return el.getAttribute(`r:${name}`) || el.getAttributeNS("http://schemas.openxmlformats.org/officeDocument/2006/relationships", name) || "";
}

function boolAttr(el: Element | null | undefined, name: string): boolean {
  const v = el?.getAttribute(name);
  return v === "1" || v === "true";
}

function normalizePath(baseDir: string, target: string): string {
  const t = target.startsWith("/") ? target.slice(1) : target;
  const parts = `${baseDir}/${t}`.split("/");
  const out: string[] = [];
  for (const p of parts) {
    if (!p || p === ".") continue;
    if (p === "..") out.pop();
    else out.push(p);
  }
  return out.join("/");
}

interface Rel { target: string; external: boolean }

async function readRels(zip: Awaited<ReturnType<typeof openOfficeZip>>, relsPath: string, baseDir: string): Promise<Map<string, Rel>> {
  const map = new Map<string, Rel>();
  const file = zip.file(relsPath);
  if (!file) return map;
  const doc = parseXml(await file.async("string"), relsPath);
  for (const rel of Array.from(doc.getElementsByTagName("*"))) {
    if (rel.localName !== "Relationship") continue;
    const id = rel.getAttribute("Id");
    const target = rel.getAttribute("Target");
    if (!id || !target) continue;
    map.set(id, {
      target: rel.getAttribute("TargetMode") === "External" ? target : normalizePath(baseDir, target),
      external: rel.getAttribute("TargetMode") === "External",
    });
  }
  return map;
}

function hexColor(value: string | null): string | undefined {
  const v = (value || "").trim().toLowerCase();
  return /^[0-9a-f]{6}$/.test(v) ? `#${v}` : undefined;
}

function resolveColor(el: Element | null | undefined, theme: Map<string, string>): string | undefined {
  if (!el) return undefined;
  for (const name of ["srgbClr", "sysClr", "schemeClr", "prstClr"]) {
    const c = descendant(el, name);
    if (!c) continue;
    // Colours become inline CSS backgrounds/borders in the Studio page. Only accept a
    // six-digit hex value; anything else (notably `fff url(https://…)`) could turn into a
    // CSS shorthand and make the browser fetch a remote URL.
    if (name === "srgbClr") return hexColor(c.getAttribute("val"));
    if (name === "sysClr") return hexColor(c.getAttribute("lastClr"));
    if (name === "schemeClr") {
      const val = (c.getAttribute("val") || "").toLowerCase();
      return theme.get(val) || (val === "bg1" || val === "lt1" ? "#ffffff" : val === "tx1" || val === "dk1" ? "#000000" : undefined);
    }
    const val = (c.getAttribute("val") || "").toLowerCase();
    const presets: Record<string, string> = { white: "#ffffff", black: "#000000", red: "#ff0000", green: "#008000", blue: "#0000ff", yellow: "#ffff00", gray: "#808080", grey: "#808080", orange: "#ffa500", purple: "#800080" };
    return presets[val];
  }
  return undefined;
}

function loadTheme(xml: string): Map<string, string> {
  const map = new Map<string, string>();
  try {
    const doc = parseXml(xml, "theme");
    const scheme = descendant(doc.documentElement, "clrScheme");
    for (const c of scheme ? kids(scheme) : []) {
      const color = resolveColor(c, new Map()) || resolveColor(c, map);
      if (color) map.set((c.localName || "").toLowerCase(), color);
    }
  } catch {
    // A missing/broken theme just means scheme colours fall back to defaults.
  }
  return map;
}

function rectOf(xfrm: Element | null, cx: number, cy: number): PptxRect | null {
  if (!xfrm) return null;
  const off = child(xfrm, "off");
  const ext = child(xfrm, "ext");
  if (!off || !ext) return null;
  const x = Number(off.getAttribute("x") || 0);
  const y = Number(off.getAttribute("y") || 0);
  const w = Number(ext.getAttribute("cx") || 0);
  const h = Number(ext.getAttribute("cy") || 0);
  if (!Number.isFinite(x + y + w + h)) return null;
  return { x: x / cx, y: y / cy, w: w / cx, h: h / cy };
}

function placeholderOf(el: Element): { type: string; idx: number } | null {
  const ph = descendant(el, "ph");
  if (!ph) return null;
  return { type: ph.getAttribute("type") || "body", idx: Number(ph.getAttribute("idx") || 0) };
}

function parseParagraphs(txBody: Element | null, theme: Map<string, string>): PptxParagraph[] {
  if (!txBody) return [];
  const out: PptxParagraph[] = [];
  for (const p of childrenOf(txBody, "p")) {
    const pPr = child(p, "pPr");
    const alignRaw = pPr?.getAttribute("algn") || "";
    const align = alignRaw === "ctr" ? "center" : alignRaw === "r" ? "right" : alignRaw === "just" ? "justify" : alignRaw === "l" ? "left" : undefined;
    const level = Number(pPr?.getAttribute("lvl") || 0);
    let bullet: string | undefined;
    if (pPr) {
      const buChar = descendant(pPr, "buChar");
      const buAuto = descendant(pPr, "buAutoNum");
      const buNone = descendant(pPr, "buNone");
      if (buChar) bullet = buChar.getAttribute("char") || "•";
      else if (buAuto) bullet = "•";
      else if (buNone) bullet = "";
    }
    const runs: PptxRun[] = [];
    for (const node of kids(p)) {
      if (node.localName === "br") {
        runs.push({ text: "\n" });
        continue;
      }
      if (node.localName !== "r" && node.localName !== "fld") continue;
      const rPr = child(node, "rPr");
      const t = child(node, "t");
      const text = t?.textContent ?? "";
      if (!text) continue;
      const sz = Number(rPr?.getAttribute("sz") || 0);
      const fill = child(rPr || undefined, "solidFill");
      runs.push({
        text,
        bold: boolAttr(rPr, "b"),
        italic: boolAttr(rPr, "i"),
        underline: rPr ? (rPr.getAttribute("u") || "none") !== "none" : false,
        strike: rPr ? (rPr.getAttribute("strike") || "noStrike") !== "noStrike" : false,
        size: sz > 0 ? sz / 100 : undefined,
        color: fill ? resolveColor(fill, theme) : undefined,
      });
    }
    out.push({ runs, align, level, bullet });
  }
  return out;
}

function isTextEmpty(paragraphs: PptxParagraph[]): boolean {
  return !paragraphs.some((p) => p.runs.some((r) => r.text.trim() !== ""));
}

async function parsePptx(bytes: ArrayBuffer): Promise<PptxDeck> {
  const zip = await openOfficeZip(bytes);
  const presFile = zip.file("ppt/presentation.xml");
  if (!presFile) throw new Error("not a PowerPoint document (ppt/presentation.xml missing)");
  const pres = parseXml(await presFile.async("string"), "presentation");
  const sldSz = pres.getElementsByTagName("*");
  let cx = 12192000;
  let cy = 6858000;
  for (const el of Array.from(sldSz)) {
    if (el.localName === "sldSz") {
      cx = Number(el.getAttribute("cx") || cx);
      cy = Number(el.getAttribute("cy") || cy);
      break;
    }
  }
  if (!(cx > 0 && cy > 0)) { cx = 12192000; cy = 6858000; }
  const presRels = await readRels(zip, "ppt/_rels/presentation.xml.rels", "ppt");
  const slidePaths: string[] = [];
  const idList = descendant(pres.documentElement, "sldIdLst");
  if (idList) {
    for (const s of childrenOf(idList, "sldId")) {
      const rel = presRels.get(rId(s, "id"));
      if (rel && !rel.external) slidePaths.push(rel.target);
    }
  }
  if (!slidePaths.length) {
    slidePaths.push(...Object.keys(zip.files)
      .filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
      .sort((a, b) => Number(a.match(/(\d+)\.xml$/)![1]) - Number(b.match(/(\d+)\.xml$/)![1])));
  }
  if (!slidePaths.length) throw new Error("this presentation has no slides");

  const themeFile = zip.file("ppt/theme/theme1.xml");
  const theme = themeFile ? loadTheme(await themeFile.async("string")) : new Map<string, string>();
  const warnings = new Set<string>();
  let truncated = false;
  if (slidePaths.length > MAX_SLIDES) {
    truncated = true;
    warnings.add(`showing the first ${MAX_SLIDES} slides`);
  }

  let imageBytes = 0;
  const imageCache = new Map<string, Promise<string | null>>();
  const loadImage = (path: string): Promise<string | null> => {
    const cached = imageCache.get(path);
    if (cached) return cached;
    const p = (async (): Promise<string | null> => {
      const file = zip.file(path);
      if (!file) {
        warnings.add("a referenced image is missing");
        return null;
      }
      const ext = (path.split(".").pop() || "").toLowerCase();
      if (!["png", "jpg", "jpeg", "gif", "webp", "bmp"].includes(ext)) {
        warnings.add(`unsupported image format .${ext} skipped`);
        return null;
      }
      const size = (file as unknown as { _data?: { uncompressedSize?: number } })._data?.uncompressedSize;
      if (typeof size !== "number" || !Number.isFinite(size) || size < 0) {
        warnings.add("cannot verify an embedded image size; skipped");
        return null;
      }
      if (size > MAX_IMAGE_BYTES) {
        warnings.add("large embedded image skipped");
        return null;
      }
      if (imageBytes + size > MAX_IMAGE_TOTAL) {
        warnings.add("image budget exceeded; later images skipped");
        return null;
      }
      const b64 = await file.async("base64");
      imageBytes += size;
      const mime = ext === "png" ? "image/png" : ext === "gif" ? "image/gif" : ext === "webp" ? "image/webp" : ext === "bmp" ? "image/bmp" : "image/jpeg";
      return `data:${mime};base64,${b64}`;
    })();
    imageCache.set(path, p);
    return p;
  };

  const unsupported = (xml: string): void => {
    if (/<(?:\w+:)?timing\b/.test(xml) || /<(?:\w+:)?transition\b/.test(xml)) warnings.add("animations/transitions are not played");
    if (/<(?:\w+:)?chart\b/.test(xml)) warnings.add("charts are not rendered");
    if (/<(?:\w+:)?oleObj\b|<(?:\w+:)?contentPart\b/.test(xml)) warnings.add("embedded objects are not rendered");
    if (/<(?:\w+:)?videoFile\b|<(?:\w+:)?audioFile\b/.test(xml)) warnings.add("audio/video is not played");
    if (/<(?:\w+:)?relIds\b/.test(xml)) warnings.add("SmartArt diagrams are not rendered");
  };

  const slides: PptxSlide[] = [];
  for (const slidePath of slidePaths.slice(0, MAX_SLIDES)) {
    try {
      const slideFile = zip.file(slidePath);
      if (!slideFile) continue;
      const xml = await slideFile.async("string");
      unsupported(xml);
      const doc = parseXml(xml, slidePath);
      const relsPath = slidePath.replace(/^(ppt\/slides\/)([^/]+)$/, "$1_rels/$2.rels");
      const rels = await readRels(zip, relsPath, "ppt/slides");

      // Layout placeholders supply geometry when the slide shape inherits its position.
      const layoutRel = Array.from(rels.values()).find((r) => /slideLayout$/.test(r.target) || /slideLayout/.test(r.target));
      const layoutMap = new Map<string, PptxRect>();
      const layoutFile = layoutRel ? zip.file(layoutRel.target) : null;
      if (layoutFile) {
        try {
          const layoutDoc = parseXml(await layoutFile.async("string"), "slide layout");
          for (const sp of Array.from(layoutDoc.getElementsByTagName("*"))) {
            if (sp.localName !== "sp") continue;
            const ph = placeholderOf(sp);
            if (!ph) continue;
            const xfrm = child(child(sp, "spPr"), "xfrm") || child(sp, "xfrm");
            const r = rectOf(xfrm, cx, cy);
            if (r) {
              layoutMap.set(`${ph.type}:${ph.idx}`, r);
              if (!layoutMap.has(ph.type)) layoutMap.set(ph.type, r);
            }
          }
        } catch {
          // Layout is a best-effort geometry hint only.
        }
      }

      const elements: PptxElement[] = [];
      let fallbackY = 0.08;
      const topMap: Mapper = (x, y, w, h) => ({ x: x / cx, y: y / cy, w: w / cx, h: h / cy });

      const getRect = (el: Element, ph: { type: string; idx: number } | null, map: Mapper): PptxRect | null => {
        const xfrm = child(child(el, "spPr"), "xfrm") || child(el, "xfrm") || child(child(el, "grpSpPr"), "xfrm");
        const off = xfrm ? child(xfrm, "off") : null;
        const ext = xfrm ? child(xfrm, "ext") : null;
        if (off && ext) {
          return map(Number(off.getAttribute("x") || 0), Number(off.getAttribute("y") || 0), Number(ext.getAttribute("cx") || 0), Number(ext.getAttribute("cy") || 0));
        }
        if (ph) {
          const inherited = layoutMap.get(`${ph.type}:${ph.idx}`) || layoutMap.get(ph.type);
          if (inherited) return inherited;
          if (ph.type === "title" || ph.type === "ctrTitle") return { x: 0.07, y: 0.06, w: 0.86, h: 0.18 };
          if (ph.type === "subTitle" || ph.type === "body" || ph.type === "obj") return { x: 0.08, y: 0.30, w: 0.84, h: 0.56 };
          const r = { x: 0.08, y: fallbackY, w: 0.84, h: 0.16 };
          fallbackY = Math.min(0.9, fallbackY + 0.18);
          return r;
        }
        return null;
      };

      const parseShape = async (sp: Element, map: Mapper): Promise<void> => {
        if (boolAttr(descendant(sp, "cNvPr"), "hidden")) return;
        const ph = placeholderOf(sp);
        const r = getRect(sp, ph, map);
        if (!r) return;
        if (r.w <= 0 || r.h <= 0) return;
        const spPr = child(sp, "spPr");
        const txBody = child(sp, "txBody");
        const paragraphs = parseParagraphs(txBody, theme);
        const fill = spPr ? resolveColor(child(spPr, "solidFill"), theme) : undefined;
        if (!isTextEmpty(paragraphs)) {
          elements.push({
            kind: "text", ...r, paragraphs, fill,
            anchor: child(txBody, "bodyPr")?.getAttribute("anchor") || undefined,
          });
        } else if (fill) {
          elements.push({ kind: "box", ...r, fill });
        }
      };

      const parsePic = async (pic: Element, map: Mapper): Promise<void> => {
        if (boolAttr(descendant(pic, "cNvPr"), "hidden")) return;
        const r = getRect(pic, placeholderOf(pic), map);
        if (!r) return;
        const blip = descendant(pic, "blip");
        if (!blip) return;
        const link = rId(blip, "link");
        if (link) {
          warnings.add("external images are not loaded");
          return;
        }
        const id = rId(blip, "embed");
        const rel = rels.get(id);
        if (!rel || rel.external) {
          warnings.add("external images are not loaded");
          return;
        }
        const src = await loadImage(rel.target);
        if (!src) return;
        elements.push({ kind: "image", ...r, src, alt: descendant(pic, "cNvPr")?.getAttribute("name") || undefined });
      };

      const parseTable = async (frame: Element, map: Mapper): Promise<void> => {
        const xfrm = child(frame, "xfrm");
        const r = rectOf(xfrm, cx, cy);
        if (!r) return;
        const tbl = descendant(frame, "tbl");
        if (!tbl) return;
        const grid = child(tbl, "tblGrid");
        const widths = childrenOf(grid, "gridCol").map((c) => Number(c.getAttribute("w") || 0)).filter((n) => n > 0);
        const sumW = widths.reduce((a, b) => a + b, 0) || 1;
        const rows: string[][] = [];
        for (const tr of childrenOf(tbl, "tr")) {
          if (rows.length >= 80) { warnings.add("table truncated"); break; }
          const row: string[] = [];
          for (const tc of childrenOf(tr, "tc")) {
            if (row.length >= 30) { warnings.add("table truncated"); break; }
            const tx = child(tc, "txBody");
            const paras = parseParagraphs(tx, theme);
            row.push(paras.map((p) => p.runs.map((x) => x.text).join("")).join("\n"));
          }
          rows.push(row);
        }
        if (!rows.length) return;
        elements.push({
          kind: "table",
          ...map(
            Number(child(xfrm, "off")?.getAttribute("x") || 0),
            Number(child(xfrm, "off")?.getAttribute("y") || 0),
            Number(child(xfrm, "ext")?.getAttribute("cx") || 0),
            Number(child(xfrm, "ext")?.getAttribute("cy") || 0),
          ),
          rows,
          colWidths: widths.length ? widths.map((w) => w / sumW) : Array(Math.max(...rows.map((x) => x.length))).fill(1 / Math.max(...rows.map((x) => x.length))),
        });
      };

      const parseGroup = async (grp: Element, map: Mapper): Promise<void> => {
        warnings.add("grouped shapes are simplified");
        const xfrm = child(child(grp, "grpSpPr"), "xfrm") || child(grp, "xfrm");
        const off = xfrm ? child(xfrm, "off") : null;
        const ext = xfrm ? child(xfrm, "ext") : null;
        const chOff = xfrm ? child(xfrm, "chOff") : null;
        const chExt = xfrm ? child(xfrm, "chExt") : null;
        const childMap: Mapper = (x, y, w, h) => {
          if (!off || !ext || !chOff || !chExt) return map(x, y, w, h);
          const gx = Number(off.getAttribute("x") || 0) + (x - Number(chOff.getAttribute("x") || 0));
          const gy = Number(off.getAttribute("y") || 0) + (y - Number(chOff.getAttribute("y") || 0));
          const gw = Number(ext.getAttribute("cx") || 0);
          const gh = Number(ext.getAttribute("cy") || 0);
          const cw = Number(chExt.getAttribute("cx") || 1) || 1;
          const chh = Number(chExt.getAttribute("cy") || 1) || 1;
          return map(gx, gy, w * (gw / cw), h * (gh / chh));
        };
        for (const k of kids(grp)) {
          if (k.localName === "sp") await parseShape(k, childMap);
          else if (k.localName === "pic") await parsePic(k, childMap);
          else if (k.localName === "graphicFrame") await parseTable(k, childMap);
          else if (k.localName === "grpSp") await parseGroup(k, childMap);
        }
      };

      const bg = descendant(doc.documentElement, "bg");
      let background: string | undefined;
      let backgroundImage: string | undefined;
      if (bg) {
        const bgPr = descendant(bg, "bgPr");
        background = bgPr ? resolveColor(child(bgPr, "solidFill"), theme) : undefined;
        const blip = bgPr ? descendant(bgPr, "blip") : null;
        if (blip) {
          const id = rId(blip, "embed");
          const rel = rels.get(id);
          if (rel && !rel.external) backgroundImage = (await loadImage(rel.target)) || undefined;
        }
        if (!background && !backgroundImage) background = resolveColor(descendant(bg, "bgRef"), theme);
      }

      const spTree = descendant(doc.documentElement, "spTree");
      for (const k of spTree ? kids(spTree) : []) {
        if (k.localName === "sp") await parseShape(k, topMap);
        else if (k.localName === "pic") await parsePic(k, topMap);
        else if (k.localName === "graphicFrame") await parseTable(k, topMap);
        else if (k.localName === "grpSp") await parseGroup(k, topMap);
        else if (k.localName === "cxnSp") warnings.add("connector shapes are not rendered");
      }
      slides.push({ elements, background, backgroundImage });
    } catch (e) {
      warnings.add(`slide ${slides.length + 1} could not be rendered`);
    }
  }

  return { cx, cy, slides, warnings: Array.from(warnings), truncated };
}

export { parsePptx };

import { useEffect, useRef, useState } from "react";
import { fetchOfficeBytes, MAX_OFFICE_BYTES, openOfficeZip } from "./officeUtils";

const MAX_PAGES = 80;

function sanitizeDocxDom(root: HTMLElement): void {
  root.querySelectorAll("script, iframe, object, embed, link, base").forEach((n) => n.remove());
  for (const el of Array.from(root.querySelectorAll("*"))) {
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      const value = attr.value.trim();
      if (name.startsWith("on") || name === "srcdoc") {
        el.removeAttribute(attr.name);
      } else if (name === "href" || name === "xlink:href") {
        if (!value.startsWith("#")) el.removeAttribute(attr.name);
      } else if (name === "src" || name === "poster") {
        if (!value.startsWith("data:") && !value.startsWith("blob:")) el.removeAttribute(attr.name);
      }
    }
  }
}

function docxWarnings(documentXml: string): string[] {
  const out: string[] = [];
  if (/<m:oMath\b/.test(documentXml)) out.push("equations");
  if (/<w:object\b/.test(documentXml)) out.push("embedded objects");
  if (/<w:commentReference\b/.test(documentXml)) out.push("comments");
  if (/<w:ins\b|<w:del\b/.test(documentXml)) out.push("tracked changes");
  if (/<w:footnoteReference\b/.test(documentXml)) out.push("footnotes");
  return out;
}

/** DOCX: read-only, page-by-page preview rendered offline by docx-preview. The library
 *  builds DOM from the zip; we still neutralise any links/external resources and never
 *  execute macros. Pagination follows the page breaks stored in the document. */
export function DocxViewer({ path, name, size, sessionId }: {
  path: string;
  name: string;
  size: number;
  sessionId?: string;
}): JSX.Element {
  const hostRef = useRef<HTMLDivElement>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [pages, setPages] = useState(0);
  const [page, setPage] = useState(0);
  const [warnings, setWarnings] = useState<string[]>([]);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    setLoading(true);
    setError("");
    setPages(0);
    setPage(0);
    setWarnings([]);
    // Never leave the previous document on screen while the next one is loading or if it fails.
    if (hostRef.current) hostRef.current.innerHTML = "";
    void (async () => {
      try {
        if (size > MAX_OFFICE_BYTES) throw new Error(`file too large for preview (${(size / 1048576).toFixed(1)} MB)`);
        const bytes = await fetchOfficeBytes(path, sessionId);
        const zip = await openOfficeZip(bytes);
        const xml = (await zip.file("word/document.xml")?.async("string")) || "";
        if (!xml) throw new Error("not a Word document (word/document.xml missing)");
        if (!alive.current) return;
        setWarnings(docxWarnings(xml));
        const docx = await import("docx-preview");
        const host = hostRef.current;
        if (!host || !alive.current) return;
        // Render into a detached container, sanitize there, and only then attach the nodes.
        // This closes the window where a crafted hyperlink or attribute would exist in the
        // Studio document before sanitizeDocxDom had a chance to remove it.
        const scratch = document.createElement("div");
        await docx.renderAsync(bytes, scratch, undefined, {
          className: "docx",
          inWrapper: true,
          breakPages: true,
          ignoreLastRenderedPageBreak: false,
          renderHeaders: true,
          renderFooters: true,
          renderFootnotes: true,
          renderEndnotes: true,
          renderChanges: false,
          renderComments: false,
          renderAltChunks: false,
          useBase64URL: true,
        });
        if (!alive.current) return;
        sanitizeDocxDom(scratch);
        host.innerHTML = "";
        while (scratch.firstChild) host.appendChild(scratch.firstChild);
        let nodes = Array.from(host.querySelectorAll<HTMLElement>(".docx-wrapper > section.docx"));
        if (!nodes.length) nodes = Array.from(host.querySelectorAll<HTMLElement>("section.docx"));
        if (nodes.length > MAX_PAGES) {
          nodes.slice(MAX_PAGES).forEach((n) => n.remove());
          nodes = nodes.slice(0, MAX_PAGES);
          setWarnings((w) => [...w, `showing the first ${MAX_PAGES} pages`]);
        }
        setPages(nodes.length);
        setPage(0);
      } catch (e) {
        if (alive.current) setError(String((e as Error)?.message ?? e));
      } finally {
        if (alive.current) setLoading(false);
      }
    })();
    return () => { alive.current = false; };
  }, [path, name, size, sessionId]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let nodes = Array.from(host.querySelectorAll<HTMLElement>(".docx-wrapper > section.docx"));
    if (!nodes.length) nodes = Array.from(host.querySelectorAll<HTMLElement>("section.docx"));
    nodes.forEach((n, i) => { n.style.display = i === page ? "" : "none"; });
  }, [page, pages]);

  return (
    <>
      <div className="file-preview-tools">
        <span className="file-preview-note">page {pages ? page + 1 : 0} / {pages}</span>
        <div className="file-preview-actions">
          <button className="tool-tab" aria-label="previous page" disabled={page <= 0} onClick={() => setPage((p) => Math.max(0, p - 1))}>prev</button>
          <button className="tool-tab" aria-label="next page" disabled={page >= pages - 1} onClick={() => setPage((p) => Math.min(pages - 1, p + 1))}>next</button>
        </div>
      </div>
      {warnings.length ? (
        <div className="file-preview-note" role="status">
          preview is simplified; not rendered here: {warnings.join(", ")}
        </div>
      ) : null}
      {loading ? <div className="tool-note">reading document…</div> : null}
      {error ? <div className="tool-error">document preview unavailable: {error}</div> : null}
      <div className="file-docx-host" ref={hostRef} aria-label="document preview" />
    </>
  );
}

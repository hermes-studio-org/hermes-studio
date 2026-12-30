// HTML preview isolation helpers.
//
// A local HTML report is untrusted content the agent wrote from data it read. It must never
// run beside Studio with Studio's origin. Two layers are used for the ordinary preview:
//   1. a <iframe sandbox=""> (no allow-scripts, no same-origin) — browsers refuse scripts;
//   2. a restrictive CSP meta tag inserted before the document's own content.
// The explicit Run mode keeps scripts but still uses a sandboxed, opaque-origin iframe with
// network/frame/object/form access denied by CSP, and strips navigation vectors we can strip
// before the user's own markup runs.
//
// These functions only manipulate a detached DOMParser document — nothing is executed while
// preparing the preview.

const STATIC_CSP = [
  "default-src 'none'",
  "img-src data: blob:",
  "media-src data: blob:",
  "style-src 'unsafe-inline'",
  "font-src data:",
  "connect-src 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

const RUN_CSP = [
  "default-src 'none'",
  "img-src data: blob:",
  "media-src data: blob:",
  "style-src 'unsafe-inline'",
  "font-src data: blob:",
  "script-src 'unsafe-inline'",
  "connect-src 'none'",
  "frame-src 'none'",
  "worker-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

const RUN_GUARD = `(function () {
  var block = function (e) { if (e && e.preventDefault) e.preventDefault(); if (e && e.stopPropagation) e.stopPropagation(); };
  document.addEventListener("click", function (e) {
    var t = e.target;
    var a = t && t.closest ? t.closest("a[href]") : null;
    if (a) block(e);
  }, true);
  document.addEventListener("submit", block, true);
  try { window.open = function () { return null; }; } catch (e) {}
})();`;

function safeResource(value: string): boolean {
  const v = value.trim().toLowerCase();
  return v.startsWith("data:") || v.startsWith("blob:");
}

function stripElement(doc: Document, selector: string): void {
  for (const el of Array.from(doc.querySelectorAll(selector))) el.remove();
}

function injectHead(html: string, csp: string, guard?: string): string {
  const meta = `<meta http-equiv="Content-Security-Policy" content="${csp}">`;
  const guardTag = guard ? `<script>${guard}</script>` : "";
  const head = `<meta charset="utf-8">${meta}${guardTag}`;
  if (/<head\b[^>]*>/i.test(html)) return html.replace(/<head\b[^>]*>/i, (m) => `${m}${head}`);
  if (/<html\b[^>]*>/i.test(html)) return html.replace(/<html\b[^>]*>/i, (m) => `${m}<head>${head}</head>`);
  return `<!doctype html><html><head>${head}</head><body>${html}</body></html>`;
}

/** True when the document has inline scripts, event-handler attributes or javascript: URLs. */
export function htmlHasScripts(raw: string): boolean {
  if (/<script\b/i.test(raw)) return true;
  if (/\son[a-z]+\s*=/i.test(raw)) return true;
  if (/javascript\s*:/i.test(raw)) return true;
  return false;
}

/**
 * True when any script or inline handler can navigate the frame away (location assignment,
 * window.open, javascript: URL). Chromium does not implement CSP `navigate-to`, so we cannot
 * veto a script-initiated location change before its request; pages that can do it do not get
 * the isolated Run mode at all (static preview stays available). The host still watches frame
 * loads for the remaining shapes as a last-resort guard.
 */
export function htmlHasNavigationScripts(raw: string): boolean {
  const doc = new DOMParser().parseFromString(raw, "text/html");
  const chunks: string[] = [];
  for (const s of Array.from(doc.querySelectorAll("script"))) chunks.push(s.textContent || "");
  for (const el of Array.from(doc.querySelectorAll("*"))) {
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      if (name.startsWith("on")) chunks.push(attr.value);
      else if (name === "href" || name === "src" || name === "xlink:href" || name === "action" || name === "formaction") {
        if (/^\s*javascript:/i.test(attr.value)) chunks.push(attr.value);
      }
    }
  }
  const code = chunks.join("\n");
  // `location.hash` stays in-document and cannot leave it; any other use of location can.
  const usesLocation = /\blocation\b(?!\s*\.\s*hash\b)/.test(code);
  const opensWindow = /\bopen\s*\(/.test(code);
  return usesLocation || opensWindow;
}

/**
 * Prepare the inert preview. Scripts and active elements are removed; external resources
 * lose their URL attributes (the CSP is the second fence). Links are neutralised so a static
 * preview cannot navigate the frame to a remote page.
 */
export function prepareStaticHtml(raw: string): string {
  const doc = new DOMParser().parseFromString(raw, "text/html");
  // Active/embedded elements: remove them entirely rather than leaving a half-working shell.
  stripElement(doc, "script, noscript, iframe, frame, frameset, object, embed, applet, base, link");
  stripElement(doc, "meta[http-equiv]");
  for (const el of Array.from(doc.querySelectorAll("*"))) {
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      const value = attr.value;
      if (name.startsWith("on") || name === "srcdoc") {
        el.removeAttribute(attr.name);
        continue;
      }
      if (name === "href" || name === "xlink:href") {
        // Keep in-page anchors; anything else could navigate or fetch.
        if (!value.trim().startsWith("#")) el.removeAttribute(attr.name);
        continue;
      }
      if (name === "src" || name === "poster" || name === "data" || name === "background") {
        if (!safeResource(value)) el.removeAttribute(attr.name);
        continue;
      }
      if (name === "srcset" || name === "action" || name === "formaction") {
        el.removeAttribute(attr.name);
      }
    }
  }
  const html = "<!doctype html>\n" + doc.documentElement.outerHTML;
  return injectHead(html, STATIC_CSP);
}

/**
 * Prepare the explicit Run document. The user's markup (including inline scripts) is kept,
 * but the page lives in an opaque sandboxed frame with no network, no frames, no forms and
 * no top navigation; a small guard runs first to neutralise link clicks and form submits.
 * Original CSP meta tags are removed so a page that shipped `script-src 'none'` does not
 * silently defeat the explicit Run.
 *
 * Chromium does not implement CSP `navigate-to`, so a script that assigns location.href can
 * still make its own frame request a remote document. The host watches frame loads and drops
 * the navigated document, returning to the static preview; link clicks and form submits are
 * vetoed before a request is made.
 */
export function prepareRunHtml(raw: string): string {
  const doc = new DOMParser().parseFromString(raw, "text/html");
  stripElement(doc, "base, meta[http-equiv]");
  const html = "<!doctype html>\n" + doc.documentElement.outerHTML;
  return injectHead(html, RUN_CSP, RUN_GUARD);
}

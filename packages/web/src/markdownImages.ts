// Chat markdown image layout: constrain the preview (both width and height), tag long
// screenshots with an explicit "查看长图" affordance, and group only adjacent image-only
// paragraphs. Kept as DOM enhancement because replies are sanitised HTML strings, not React
// nodes. FilePreview's own markdown path does not call this hook, so independent previews
// keep their existing layout.
import { useEffect, type RefObject } from "react";

/** Long screenshot: tall enough that fit-to-column would take several screens. */
export const LONG_RATIO = 2.4;

function isLongImage(w: number, h: number): boolean {
  return w > 0 && h > 0 && h / w >= LONG_RATIO;
}

function isHint(node: Node): boolean {
  return node instanceof HTMLElement && node.classList.contains("md-img-long-note");
}

function isImageOnlyParagraph(el: Element): boolean {
  if (el.tagName !== "P" || el.closest(".md-image-group")) return false;
  const images = el.querySelectorAll("img.md-img");
  if (!images.length) return false;
  for (const node of Array.from(el.childNodes)) {
    if (node.nodeType === Node.TEXT_NODE) {
      if ((node.textContent || "").trim()) return false;
    } else if (node instanceof HTMLElement) {
      if (node.tagName === "BR" || isHint(node)) continue;
      if (node.tagName === "IMG" && node.classList.contains("md-img")) continue;
      if (node.tagName === "A" && node.querySelector("img.md-img") && !(node.textContent || "").trim()) continue;
      return false;
    } else {
      return false;
    }
  }
  return true;
}

/** Adjacent image-only paragraphs become a compact wrapping row. Text between images breaks
 *  the run, so a caption stays attached to its own image and paragraphs are never merged. */
function groupAdjacentImages(root: HTMLElement): void {
  const containers = [root, ...Array.from(root.querySelectorAll<HTMLElement>(".md-seg"))];
  for (const container of containers) {
    const children = Array.from(container.children);
    for (let i = 0; i < children.length; i += 1) {
      if (!isImageOnlyParagraph(children[i])) continue;
      let end = i + 1;
      while (end < children.length && isImageOnlyParagraph(children[end])) end += 1;
      if (end - i >= 2) {
        const group = document.createElement("div");
        group.className = "md-image-group";
        children[i].parentNode?.insertBefore(group, children[i]);
        for (let j = i; j < end; j += 1) group.appendChild(children[j]);
      }
      i = end - 1;
    }
  }
}

function classifyImage(img: HTMLImageElement): void {
  const w = img.naturalWidth;
  const h = img.naturalHeight;
  if (!w || !h) return;
  img.dataset.mdWidth = String(w);
  img.dataset.mdHeight = String(h);
  const linked = Boolean(img.closest("a"));
  const long = !linked && isLongImage(w, h);
  const next = img.nextElementSibling;
  const existing = next instanceof HTMLElement && next.classList.contains("md-img-long-note") ? next : null;
  if (long) {
    img.dataset.mdLong = "true";
    img.classList.add("md-img-long");
    let note = existing;
    if (!note) {
      note = document.createElement("span");
      note.className = "md-img-long-note";
      note.append("长图 · ");
      const button = document.createElement("button");
      button.type = "button";
      button.className = "md-img-long-open";
      button.textContent = "查看长图";
      button.setAttribute("aria-label", "查看长图");
      button.dataset.openMode = "width";
      note.append(button);
      img.insertAdjacentElement("afterend", note);
    }
    const button = note.querySelector<HTMLButtonElement>(".md-img-long-open");
    if (button) {
      button.dataset.lightboxSrc = img.dataset.lightboxSrc ?? img.src;
      button.dataset.lightboxAlt = img.dataset.lightboxAlt ?? img.alt;
    }
  } else {
    delete img.dataset.mdLong;
    img.classList.remove("md-img-long");
    if (existing) existing.remove();
  }
}

function bindImage(img: HTMLImageElement): void {
  img.dataset.mdImage = "true";
  if (img.dataset.mdBound === "1") {
    if (img.complete) classifyImage(img);
    return;
  }
  img.dataset.mdBound = "1";
  const run = (): void => classifyImage(img);
  img.addEventListener("load", run);
  img.addEventListener("error", run);
  if (img.complete) run();
}

export function enhanceMarkdownImages(root: HTMLElement | null): void {
  if (!root) return;
  groupAdjacentImages(root);
  for (const img of Array.from(root.querySelectorAll<HTMLImageElement>("img.md-img[data-lightbox-src]"))) {
    bindImage(img);
  }
}

/** Run after every rendered HTML update. The root is a live DOM string container, so images
 *  that arrive with a streamed chunk are found on the next effect pass. */
export function useMarkdownImages(root: RefObject<HTMLElement | null>, signature: string): void {
  useEffect(() => {
    enhanceMarkdownImages(root.current);
  }, [root, signature]);
}

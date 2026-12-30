import { rawFileUrl } from "../state";

export const MAX_OFFICE_BYTES = 20 * 1024 * 1024;
export const MAX_OOXML_UNCOMPRESSED = 80 * 1024 * 1024;
export const MAX_OOXML_ENTRIES = 20000;

export async function fetchOfficeBytes(path: string, sessionId: string | undefined, maxBytes = MAX_OFFICE_BYTES): Promise<ArrayBuffer> {
  const res = await fetch(rawFileUrl(path, { sessionId }));
  if (!res.ok) throw new Error(`cannot read file (${res.status})`);
  const declared = Number(res.headers.get("content-length") || "0");
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error(`file too large for preview (${(declared / 1048576).toFixed(1)} MB)`);
  }
  const buf = await res.arrayBuffer();
  if (buf.byteLength > maxBytes) throw new Error(`file too large for preview (${(buf.byteLength / 1048576).toFixed(1)} MB)`);
  return buf;
}

/** OOXML files are zip containers: reject an archive whose declared uncompressed size or
 *  entry count is absurd before handing it to a parser that would inflate it all. */
export async function openOfficeZip(data: ArrayBuffer) {
  const JSZip = (await import("jszip")).default;
  let zip: Awaited<ReturnType<typeof JSZip.loadAsync>>;
  try {
    zip = await JSZip.loadAsync(data);
  } catch {
    throw new Error("not a readable Office zip container");
  }
  const entries = Object.values(zip.files);
  if (entries.length > MAX_OOXML_ENTRIES) throw new Error(`too many internal files (${entries.length})`);
  let total = 0;
  for (const entry of entries) {
    if (entry.dir) continue;
    const size = (entry as unknown as { _data?: { uncompressedSize?: number } })._data?.uncompressedSize;
    if (typeof size !== "number" || !Number.isFinite(size) || size < 0) {
      throw new Error("cannot verify the archive's uncompressed size");
    }
    total += size;
    if (total > MAX_OOXML_UNCOMPRESSED) throw new Error("uncompressed content is too large to preview");
  }
  return zip;
}

export async function checkZipBounds(data: ArrayBuffer): Promise<void> {
  await openOfficeZip(data);
}

export function dataUrl(base64: string, ext: string): string {
  const e = ext.toLowerCase();
  const mime = e === "png" ? "image/png"
    : e === "jpg" || e === "jpeg" ? "image/jpeg"
    : e === "gif" ? "image/gif"
    : e === "webp" ? "image/webp"
    : e === "svg" ? "image/svg+xml"
    : e === "bmp" ? "image/bmp"
    : "application/octet-stream";
  return `data:${mime};base64,${base64}`;
}

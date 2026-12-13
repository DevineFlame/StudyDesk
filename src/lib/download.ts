/** Save a Blob as a file (works in Safari/iPadOS: it offers Open / Save to Files). */
export function saveBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}
export const safeName = (s: string, fallback: string) => s.replace(/[^\p{L}\p{N} ._-]+/gu, "").trim() || fallback;

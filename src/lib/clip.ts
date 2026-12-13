import type { PDFDocumentProxy } from "pdfjs-dist";
import type { NRect } from "../db";

const MAX_PIXELS = 16_000_000;

/** Render a region of a page at a sharp resolution (independent of the on-screen zoom) as a PNG. */
export async function clipRegion(pdf: PDFDocumentProxy, pageNumber: number, r: NRect) {
  const page = await pdf.getPage(pageNumber);
  const base = page.getViewport({ scale: 1 });
  const wanted = Math.min(4, Math.max(2, 900 / (base.width * r.w)));
  const scale = Math.min(wanted, Math.sqrt(MAX_PIXELS / (base.width * base.height)));
  const viewport = page.getViewport({ scale });

  const full = document.createElement("canvas");
  full.width = Math.floor(viewport.width);
  full.height = Math.floor(viewport.height);
  const fctx = full.getContext("2d")!;
  fctx.fillStyle = "#fff";
  fctx.fillRect(0, 0, full.width, full.height);
  await page.render({ canvasContext: fctx, viewport }).promise;

  const sx = Math.round(r.x * full.width), sy = Math.round(r.y * full.height);
  const sw = Math.max(1, Math.round(r.w * full.width)), sh = Math.max(1, Math.round(r.h * full.height));
  const out = document.createElement("canvas");
  out.width = sw; out.height = sh;
  out.getContext("2d")!.drawImage(full, sx, sy, sw, sh, 0, 0, sw, sh);
  // Trim the blank margins of the page so the clip is just the content (text stays big in the card).
  const box = contentBounds(out);
  let final = out, fw = sw, fh = sh;
  if (box) {
    const pad = Math.round(scale * 3);
    const x = Math.max(0, box.x - pad), y = Math.max(0, box.y - pad);
    const w = Math.min(sw - x, box.w + pad * 2), h = Math.min(sh - y, box.h + pad * 2);
    if (w > 8 && h > 8) {
      final = document.createElement("canvas");
      final.width = fw = w; final.height = fh = h;
      final.getContext("2d")!.drawImage(out, x, y, w, h, 0, 0, w, h);
    }
  }
  const blob = await new Promise<Blob>((res, rej) =>
    final.toBlob(b => (b ? res(b) : rej(new Error("toBlob failed"))), "image/png"));
  // naturalWidth is in PDF units (CSS px at 100% zoom): a card this wide shows the text at its real size
  return { blob, aspect: fw / fh, naturalWidth: fw / scale };
}

/** Bounding box of everything that isn't (near) white, or null if the area is blank. */
function contentBounds(c: HTMLCanvasElement): { x: number; y: number; w: number; h: number } | null {
  const { width, height } = c;
  const data = c.getContext("2d")!.getImageData(0, 0, width, height).data;
  let minX = width, minY = height, maxX = -1, maxY = -1;
  for (let y = 0; y < height; y++) {
    const row = y * width * 4;
    for (let x = 0; x < width; x++) {
      const i = row + x * 4;
      if (data[i + 3] > 8 && (data[i] < 242 || data[i + 1] < 242 || data[i + 2] < 242)) {
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
      }
    }
  }
  return maxX < 0 ? null : { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
}

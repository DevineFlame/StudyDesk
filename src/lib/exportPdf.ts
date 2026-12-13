import type { Annotation, Board } from "../db";

const hex = (c: string) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(c.trim());
  const n = m ? parseInt(m[1], 16) : 0x222222;
  return { r: ((n >> 16) & 255) / 255, g: ((n >> 8) & 255) / 255, b: (n & 255) / 255 };
};

/**
 * Writes the highlights, pen strokes and notes into a copy of the original PDF.
 * Everything is drawn into the page so every viewer (Preview, GoodNotes, Acrobat…) shows it;
 * highlight notes are additionally added as standard sticky-note annotations.
 */
export async function annotatedPdf(file: Blob, annotations: Annotation[]): Promise<Blob> {
  const { PDFDocument, rgb, BlendMode, PDFHexString, LineCapStyle } = await import("pdf-lib");
  const doc = await PDFDocument.load(await file.arrayBuffer(), { ignoreEncryption: true });
  const pages = doc.getPages();
  for (const a of annotations) {
    const page = pages[a.page - 1];
    if (!page) continue;
    const cb = page.getCropBox();
    const rot = ((page.getRotation().angle % 360) + 360) % 360;
    const W = rot % 180 ? cb.height : cb.width, H = rot % 180 ? cb.width : cb.height;   // as displayed
    // displayed (0..1 from top-left) -> PDF user space
    const map = (u: number, v: number): [number, number] => {
      const dx = u * W, dy = v * H;
      switch (rot) {
        case 90: return [cb.x + dy, cb.y + dx];
        case 180: return [cb.x + cb.width - dx, cb.y + dy];
        case 270: return [cb.x + cb.width - dy, cb.y + cb.height - dx];
        default: return [cb.x + dx, cb.y + cb.height - dy];
      }
    };
    const col = hex(a.color);
    if (a.kind === "highlight") {
      for (const r of a.rects) {
        const [x1, y1] = map(r.x, r.y), [x2, y2] = map(r.x + r.w, r.y + r.h);
        page.drawRectangle({ x: Math.min(x1, x2), y: Math.min(y1, y2), width: Math.abs(x2 - x1), height: Math.abs(y2 - y1),
          color: rgb(col.r, col.g, col.b), opacity: 0.45, blendMode: BlendMode.Multiply });
      }
      if (a.note && a.rects.length) {
        const r0 = a.rects[0];
        const [x, y] = map(r0.x + r0.w, r0.y);
        const ref = doc.context.register(doc.context.obj({
          Type: "Annot", Subtype: "Text", Name: "Note", F: 4,
          Rect: [x, y - 18, x + 18, y], Contents: PDFHexString.fromText(a.note), C: [col.r, col.g, col.b]
        }));
        page.node.addAnnot(ref);
      }
    } else if (a.points.length > 1) {
      const thickness = Math.max(0.6, a.width * W);
      for (let i = 1; i < a.points.length; i++) {
        const [x1, y1] = map(a.points[i - 1][0], a.points[i - 1][1]);
        const [x2, y2] = map(a.points[i][0], a.points[i][1]);
        page.drawLine({ start: { x: x1, y: y1 }, end: { x: x2, y: y2 }, thickness, color: rgb(col.r, col.g, col.b), lineCap: LineCapStyle.Round });
      }
    }
  }
  const bytes = await doc.save();
  return new Blob([bytes as BlobPart], { type: "application/pdf" });
}

/** The whole workspace as one (zoomable, vector) PDF page, laid out as it looks on the board. */
export async function boardPdf(board: Board): Promise<Blob> {
  const { PDFDocument, rgb, StandardFonts, LineCapStyle } = await import("pdf-lib");
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const supported = new Set(font.getCharacterSet());
  const clean = (s: string) => Array.from(s.replace(/\t/g, "  ")).map(ch => ch === "\n" || supported.has(ch.codePointAt(0)!) ? ch : "?").join("");
  const HEAD = 28;

  const items = [...board.items].sort((a, b) => a.z - b.z);
  const pad = 40;
  let minX = 0, minY = 0, maxX = 600, maxY = 400;
  if (items.length) {
    minX = Math.min(...items.map(i => i.x)); minY = Math.min(...items.map(i => i.y));
    maxX = Math.max(...items.map(i => i.x + i.w)); maxY = Math.max(...items.map(i => i.y + i.h));
  }
  const width = maxX - minX + pad * 2, height = maxY - minY + pad * 2;
  const page = doc.addPage([width, height]);
  const X = (x: number) => x - minX + pad;
  const Y = (y: number) => height - (y - minY + pad);   // top-left px -> PDF y

  const wrap = (text: string, size: number, maxW: number, f = font) => {
    const lines: string[] = [];
    for (const para of clean(text).split("\n")) {
      let line = "";
      for (const word of para.split(/(\s+)/)) {
        const t = line + word;
        if (f.widthOfTextAtSize(t, size) <= maxW || !line) line = t; else { lines.push(line.trimEnd()); line = word.trimStart(); }
      }
      lines.push(line.trimEnd());
    }
    return lines;
  };
  const drawText = (text: string, x: number, y: number, w: number, h: number, size = 11) => {
    let ty = y + size + 2;
    for (const ln of wrap(text, size, w)) {
      if (ty > y + h) break;
      if (ln) page.drawText(ln, { x, y: Y(ty), size, font, color: rgb(0.13, 0.13, 0.13) });
      ty += size * 1.3;
    }
  };

  for (const it of items) {
    page.drawRectangle({ x: X(it.x), y: Y(it.y + it.h), width: it.w, height: it.h, color: rgb(1, 1, 1), borderColor: rgb(0.8, 0.82, 0.78), borderWidth: 0.8 });
    if (it.type === "text") {
      drawText(it.text, X(it.x) + 8, it.y - minY + pad + HEAD - 10, it.w - 16, it.h - HEAD);
    } else if (it.type === "excerpt") {
      const c = hex(it.color);
      page.drawRectangle({ x: X(it.x), y: Y(it.y + it.h), width: 5, height: it.h, color: rgb(c.r, c.g, c.b) });
      drawText(it.text, X(it.x) + 14, it.y - minY + pad + HEAD - 12, it.w - 24, it.h - HEAD - 14);
      page.drawText(clean(`${it.docName} · p.${it.page}`).slice(0, 60), { x: X(it.x) + 14, y: Y(it.y + it.h - 6), size: 7.5, font: bold, color: rgb(0.39, 0.49, 0.39) });
    } else if (it.type === "image") {
      try {
        const bytes = new Uint8Array(await it.image.arrayBuffer());
        const img = it.image.type.includes("jpeg") ? await doc.embedJpg(bytes) : await doc.embedPng(bytes);
        const iw = it.w, ih = it.w / it.aspect;
        page.drawImage(img, { x: X(it.x), y: Y(it.y + HEAD + ih), width: iw, height: ih });
        page.drawText(clean(`${it.docName} · p.${it.page}`).slice(0, 60), { x: X(it.x) + 8, y: Y(it.y + it.h - 6), size: 7.5, font: bold, color: rgb(0.39, 0.49, 0.39) });
      } catch { /* skip an image that can't be embedded */ }
    } else {
      for (const st of it.strokes) {
        const c = hex(st.color);
        for (let i = 1; i < st.pts.length; i++) {
          page.drawLine({
            start: { x: X(it.x) + st.pts[i - 1][0], y: Y(it.y + HEAD + st.pts[i - 1][1]) },
            end: { x: X(it.x) + st.pts[i][0], y: Y(it.y + HEAD + st.pts[i][1]) },
            thickness: st.width, color: rgb(c.r, c.g, c.b), lineCap: LineCapStyle.Round
          });
        }
      }
    }
  }
  page.drawText(clean(board.name), { x: pad, y: height - pad / 2 - 4, size: 12, font: bold, color: rgb(0.15, 0.23, 0.19) });
  const bytes = await doc.save();
  return new Blob([bytes as BlobPart], { type: "application/pdf" });
}

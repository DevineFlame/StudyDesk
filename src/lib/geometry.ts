import type { NRect } from "../db";

/**
 * A text selection reports one rectangle per text fragment. Merge fragments that sit on the
 * same line so a highlight is a clean bar per line, and drop oversized element boxes.
 */
export function mergeRects(rects: NRect[]): NRect[] {
  const sorted = rects
    .filter(r => r.w > 0.001 && r.h > 0.002 && r.h < 0.08)
    .sort((a, b) => a.y - b.y || a.x - b.x);
  const out: NRect[] = [];
  for (const r of sorted) {
    const m = out.find(o =>
      Math.abs(o.y + o.h / 2 - (r.y + r.h / 2)) < Math.min(o.h, r.h) * 0.5 &&
      r.x <= o.x + o.w + 0.005 && r.x + r.w >= o.x - 0.005);
    if (m) {
      const x2 = Math.max(m.x + m.w, r.x + r.w), y2 = Math.max(m.y + m.h, r.y + r.h);
      m.x = Math.min(m.x, r.x); m.y = Math.min(m.y, r.y);
      m.w = x2 - m.x; m.h = y2 - m.y;
    } else out.push({ ...r });
  }
  return out;
}

export function pointInRect(x: number, y: number, r: NRect, pad = 0): boolean {
  return x >= r.x - pad && x <= r.x + r.w + pad && y >= r.y - pad && y <= r.y + r.h + pad;
}

export function rectFromPoints(a: [number, number], b: [number, number]): NRect {
  return { x: Math.min(a[0], b[0]), y: Math.min(a[1], b[1]), w: Math.abs(a[0] - b[0]), h: Math.abs(a[1] - b[1]) };
}

export function newId(): string {
  // crypto.randomUUID only exists in secure contexts; the dev server on the iPad is plain http.
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(b, x => x.toString(16).padStart(2, "0")).join("");
}

import type { Board } from "../db";

/**
 * Find a spot for a new card in the visible part of the board that doesn't overlap existing
 * cards. Scans left-to-right, top-to-bottom; if the board is crowded it falls back to a stagger.
 */
let visible = { w: 520, h: 480 };
/** The workspace reports how big its visible canvas is, so new cards never land off-screen. */
export function setVisibleSize(w: number, h: number) { if (w > 0 && h > 0) visible = { w, h }; }

export function findFreeSpot(b: Board, w: number, h: number): { x: number; y: number } {
  const vx = -b.view.x / b.view.scale, vy = -b.view.y / b.view.scale;
  const gap = 14, step = 20;
  const maxX = Math.max(vx + gap, vx + visible.w / b.view.scale - w - gap);
  const free = (x: number, y: number) => b.items.every(i =>
    x + w + gap <= i.x || i.x + i.w + gap <= x || y + h + gap <= i.y || i.y + i.h + gap <= y);
  // scan the visible columns top to bottom, continuing below the visible area until there is room
  const bottom = b.items.reduce((m, i) => Math.max(m, i.y + i.h), vy) + gap;
  for (let y = vy + gap; y <= bottom; y += step)
    for (let x = vx + gap; x <= maxX; x += step)
      if (free(x, y)) return { x, y };
  return { x: vx + gap, y: bottom };
}

/** Pan the view (only if needed) so a card at (x,y,w,h) is fully visible. */
export function revealView(b: Board, x: number, y: number, w: number, h: number): Board["view"] {
  const s = b.view.scale, gap = 14;
  let vx = -b.view.x / s, vy = -b.view.y / s;
  const vw = visible.w / s, vh = visible.h / s;
  if (y + h + gap > vy + vh) vy = y + h + gap - vh;
  if (y < vy) vy = y - gap;
  if (x + w + gap > vx + vw) vx = x + w + gap - vw;
  if (x < vx) vx = x - gap;
  return { x: -vx * s, y: -vy * s, scale: s };
}

/** Lay every card out in tidy rows with no overlaps (keeps reading order: top-to-bottom, left-to-right). */
export function tidyItems(b: Board): Board {
  const gap = 16, rowW = Math.max(480, visible.w / b.view.scale - gap * 2);
  const items = [...b.items].sort((p, q) => Math.round(p.y / 40) - Math.round(q.y / 40) || p.x - q.x);
  let x = gap, y = gap, rowH = 0;
  const out = items.map(i => {
    if (x > gap && x + i.w > rowW) { x = gap; y += rowH + gap; rowH = 0; }
    const placed = { ...i, x, y };
    x += i.w + gap; rowH = Math.max(rowH, i.h);
    return placed;
  });
  return { ...b, items: out, view: { x: 0, y: 0, scale: b.view.scale } };
}

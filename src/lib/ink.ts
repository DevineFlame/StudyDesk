export type Pt = [number, number];

/** Distance from point p to the segment a-b. */
export function distToSegment(p: Pt, a: Pt, b: Pt) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  const t = len2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2)) : 0;
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

/** Does any point of `scribble` come within `radius` of the polyline `stroke`? (all in px) */
export function touches(scribble: Pt[], stroke: Pt[], radius: number): boolean {
  if (stroke.length === 1) return scribble.some(p => Math.hypot(p[0] - stroke[0][0], p[1] - stroke[0][1]) <= radius);
  for (const p of scribble) for (let i = 1; i < stroke.length; i++) if (distToSegment(p, stroke[i - 1], stroke[i]) <= radius) return true;
  return false;
}

/**
 * Detects a deliberate "scratch-out" rub: many long back-and-forth swings that stay in the same place.
 * Handwriting (small loops, letters that move along the line) must never match, so the rules are strict:
 * at least 6 reversals, long swings (>= 22px), no net travel along the rubbing axis and little drift sideways.
 * Callers additionally only erase when the rub actually crosses existing ink.
 */
export function isScratchOut(pts: Pt[]): boolean {
  if (pts.length < 12) return false;
  const s: Pt[] = [pts[0]];
  for (const p of pts) { const l = s[s.length - 1]; if (Math.hypot(p[0] - l[0], p[1] - l[1]) >= 6) s.push(p); }
  if (s.length < 8) return false;
  for (const axis of [0, 1] as const) {
    const other = axis === 0 ? 1 : 0;
    // split into swings at direction reversals (ignoring jitter below 3px)
    const swings: number[] = [];
    let dir = 0, run = 0;
    for (let i = 1; i < s.length; i++) {
      const d = s[i][axis] - s[i - 1][axis];
      if (Math.abs(d) < 3) continue;
      const sign = d > 0 ? 1 : -1;
      if (dir && sign !== dir) { swings.push(run); run = 0; }
      dir = sign; run += Math.abs(d);
    }
    swings.push(run);
    if (swings.length < 7) continue;                       // >= 6 reversals
    const sorted = [...swings].sort((a, b) => a - b);
    const median = sorted[sorted.length >> 1];
    if (median < 22) continue;                              // long swings only
    const net = Math.abs(s[s.length - 1][axis] - s[0][axis]);
    if (net > 1.2 * median) continue;                       // it came back to where it started
    let lo = Infinity, hi = -Infinity;
    for (const p of s) { lo = Math.min(lo, p[other]); hi = Math.max(hi, p[other]); }
    if (hi - lo > 2.2 * median) continue;                   // not travelling along a line of writing
    return true;
  }
  return false;
}

/** Smooth SVG path through the midpoints of the samples (no jagged corners on handwriting). */
export function smoothPathPx(P: Pt[]): string {
  if (!P.length) return "";
  if (P.length < 3) return "M" + P.map(q => `${q[0]} ${q[1]}`).join("L");
  let d = `M${P[0][0]} ${P[0][1]}`;
  for (let i = 1; i < P.length - 1; i++) d += `Q${P[i][0]} ${P[i][1]} ${(P[i][0] + P[i + 1][0]) / 2} ${(P[i][1] + P[i + 1][1]) / 2}`;
  const l = P[P.length - 1];
  return d + `L${l[0]} ${l[1]}`;
}

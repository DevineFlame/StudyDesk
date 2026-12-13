import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import * as pdfjsLib from "pdfjs-dist/legacy/build/pdf.mjs";
import type { PDFDocumentProxy, RenderTask } from "pdfjs-dist";
import type { Annotation, HighlightAnnotation, InkAnnotation, NRect } from "../db";
import { mergeRects, pointInRect, rectFromPoints } from "../lib/geometry";
import { isScratchOut, touches, type Pt } from "../lib/ink";

export interface PageSelection { page: number; rects: NRect[]; text: string; anchor: { x: number; y: number } }
export interface NavRequest { page: number; n: number }

// iOS/iPadOS Safari silently draws nothing if a canvas exceeds ~16.7 million pixels.
const MAX_CANVAS_PIXELS = 16_000_000;
const PEN_WIDTH = 0.0028;      // fraction of page width
const ERASER_RADIUS_PX = 14;
const GAP = 14;                // vertical gap between pages
const PAD_TOP = 14;
const TOP_PROBE = 60;          // the page under this line (px below the top edge) is "current"
export const HIGHLIGHT_COLORS = ["#ffd43b", "#69db7c", "#74c0fc", "#ff8fab"];

/** Quadratic smoothing through the midpoints of the samples: no jagged corners on handwriting. */
function smoothPath(pts: [number, number][], w: number, h: number) {
  if (!pts.length) return "";
  const P = pts.map(q => [q[0] * w, q[1] * h]);
  if (P.length < 3) return "M" + P.map(q => `${q[0]} ${q[1]}`).join("L");
  let d = `M${P[0][0]} ${P[0][1]}`;
  for (let i = 1; i < P.length - 1; i++) {
    const mx = (P[i][0] + P[i + 1][0]) / 2, my = (P[i][1] + P[i + 1][1]) / 2;
    d += `Q${P[i][0]} ${P[i][1]} ${mx} ${my}`;
  }
  const l = P[P.length - 1];
  return d + `L${l[0]} ${l[1]}`;
}

function errorName(e: unknown) { return e instanceof Error ? e.name : ""; }
const INTERACTIVE = ".hl-popover, .clip-confirm, button, textarea, input, select";

interface PageCallbacks {
  penColor: string;
  eraser: boolean;                 // pencil erases instead of drawing (temporary)
  highlighter: boolean;            // pencil swipes over text highlight it
  hlColor: string;
  onHighlightText: (page: number, rects: NRect[], text: string) => void;
  fingerDraws: boolean;            // finger / mouse also draw (for devices without a pencil)
  clipMode: boolean;               // one-shot region clip
  openId: string | null;
  onOpenHighlight: (id: string | null) => void;
  onAddInk: (page: number, points: [number, number][], width: number) => void;
  onEraseInk: (ids: string[]) => void;
  onClip: (page: number, r: NRect) => void;
  onClipDone: () => void;
  onUpdateHighlight: (id: string, patch: Partial<HighlightAnnotation>) => void;
  onDeleteAnnotation: (id: string) => void;
  onSendToBoard: (a: HighlightAnnotation) => void;
  onError: (msg: string) => void;
}

/* ------------------------------------------------------------------ one page */
interface PageProps extends PageCallbacks {
  pdf: PDFDocumentProxy;
  pageNumber: number;
  zoom: number;
  width: number;   // css px at current zoom
  height: number;
  annotations: Annotation[];
  scrollerRef: React.RefObject<HTMLDivElement | null>;
}

function PageView(p: PageProps) {
  const { pdf, pageNumber, zoom, width, height, clipMode } = p;
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const textRef = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  const [live, setLive] = useState<[number, number][] | null>(null);
  const [clipBox, setClipBox] = useState<NRect | null>(null);
  const [clipReady, setClipReady] = useState(false);
  const gesture = useRef<null | { kind: "pen" | "hl" | "eraser" | "clip"; pts: [number, number][]; start: [number, number] }>(null);
  const erased = useRef<Set<string>>(new Set());
  const cb = useRef(p);
  cb.current = p;

  const highlights = p.annotations.filter((a): a is HighlightAnnotation => a.kind === "highlight");
  const inks = p.annotations.filter((a): a is InkAnnotation => a.kind === "ink");

  // Only pages near the viewport keep a canvas; this keeps memory low on iPad.
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const margin = zoom > 1.5 ? 500 : 900;
    const io = new IntersectionObserver(([e]) => setNear(e.isIntersecting), { root: p.scrollerRef.current, rootMargin: `${margin}px 0px ${margin}px 0px` });
    io.observe(el);
    return () => io.disconnect();
  }, [zoom]);

  useEffect(() => {
    const canvas = canvasRef.current, textDiv = textRef.current;
    if (!canvas || !textDiv) return;
    if (!near) { canvas.width = 0; canvas.height = 0; textDiv.replaceChildren(); return; }
    let cancelled = false;
    let task: RenderTask | null = null;
    let textLayer: { cancel(): void } | null = null;

    (async () => {
      try {
        const pdfPage = await pdf.getPage(pageNumber);
        if (cancelled) return;
        const context = canvas.getContext("2d");
        if (!context) return;
        const cssViewport = pdfPage.getViewport({ scale: zoom });
        const dpr = window.devicePixelRatio || 1;
        const limit = Math.sqrt(MAX_CANVAS_PIXELS / (cssViewport.width * cssViewport.height));
        const outputScale = Math.min(dpr, limit);
        const viewport = pdfPage.getViewport({ scale: zoom * outputScale });
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        canvas.style.width = `${cssViewport.width}px`;
        canvas.style.height = `${cssViewport.height}px`;

        textDiv.replaceChildren();
        textDiv.style.setProperty("--scale-factor", String(zoom));
        const tl = new pdfjsLib.TextLayer({ textContentSource: pdfPage.streamTextContent(), container: textDiv, viewport: cssViewport });
        textLayer = tl;
        task = pdfPage.render({ canvasContext: context, viewport });
        await Promise.all([task.promise, tl.render()]);
      } catch (error) {
        if (cancelled || errorName(error) === "RenderingCancelledException" || errorName(error) === "AbortException") return;
        console.error(error);
        cb.current.onError("Page rendering failed");
      }
    })();
    return () => { cancelled = true; task?.cancel(); textLayer?.cancel(); };
  }, [pdf, pageNumber, zoom, near]);

  // pdf.js trick: keeps selection from jumping across gaps while dragging
  useEffect(() => {
    const text = textRef.current;
    if (!text) return;
    const stop = () => text.classList.remove("selecting");
    const start = () => text.classList.add("selecting");
    text.addEventListener("pointerdown", start);
    document.addEventListener("pointerup", stop);
    return () => { text.removeEventListener("pointerdown", start); document.removeEventListener("pointerup", stop); };
  }, []);

  // leaving clip mode clears any half-made clip
  useEffect(() => { if (!clipMode) { setClipBox(null); setClipReady(false); } }, [clipMode]);

  const norm = (e: React.PointerEvent | React.MouseEvent): [number, number] => {
    const r = wrapRef.current!.getBoundingClientRect();
    return [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height];
  };
  const toPx = (pts: [number, number][]): Pt[] => pts.map(q => [q[0] * width, q[1] * height]);

  function eraseAt(pt: [number, number]) {
    const hit: string[] = [];
    for (const ink of inks) {
      if (erased.current.has(ink.id)) continue;
      if (ink.points.some(q => Math.hypot((q[0] - pt[0]) * width, (q[1] - pt[1]) * height) < ERASER_RADIUS_PX)) {
        erased.current.add(ink.id); hit.push(ink.id);
      }
    }
    if (hit.length) p.onEraseInk(hit);
  }

  // ---- ink: Apple Pencil (pointerType "pen") draws on its own; finger/mouse draw only if enabled ----
  function inkDown(e: React.PointerEvent<HTMLDivElement>) {
    if (clipMode || (e.target as HTMLElement).closest(INTERACTIVE)) return;
    const isPen = e.pointerType === "pen";
    if (!isPen && !p.fingerDraws) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    e.preventDefault();
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* pointer already gone */ }
    const pt = norm(e);
    const stylusEraser = isPen && (e.buttons & 32) !== 0;
    const kind = p.eraser || stylusEraser ? "eraser" : (p.highlighter && isPen) ? "hl" : "pen";
    gesture.current = { kind, pts: [pt], start: pt };
    erased.current = new Set();
    if (kind === "pen" || kind === "hl") setLive([pt]); else eraseAt(pt);
  }
  function inkMove(e: React.PointerEvent<HTMLDivElement>) {
    const g = gesture.current;
    if (!g || g.kind === "clip") return;
    const pt = norm(e);
    if (g.kind === "pen" || g.kind === "hl") {
      // coalesced events give every sample the Pencil produced (smoother lines)
      const native = e.nativeEvent as PointerEvent;
      const evs = typeof native.getCoalescedEvents === "function" ? native.getCoalescedEvents() : [];
      const r = wrapRef.current!.getBoundingClientRect();
      const samples: [number, number][] = evs.length ? evs.map(c => [(c.clientX - r.left) / r.width, (c.clientY - r.top) / r.height]) : [pt];
      for (const q of samples) {
        const last = g.pts[g.pts.length - 1];
        if (Math.hypot((q[0] - last[0]) * width, (q[1] - last[1]) * height) < 0.8) continue;
        g.pts.push(q);
      }
      setLive([...g.pts]);
    } else eraseAt(pt);
  }
  function inkUp(e: React.PointerEvent<HTMLDivElement>, cancelled = false) {
    const g = gesture.current;
    if (!g || g.kind === "clip") return;
    gesture.current = null;
    if (g.kind !== "pen" && g.kind !== "hl") return;
    setLive(null);
    if (cancelled) return;
    const px = toPx(g.pts);
    const moved = px.length > 1 && Math.hypot(px[px.length - 1][0] - px[0][0], px[px.length - 1][1] - px[0][1]) > 5;
    if (px.length === 1 || (!moved && px.length < 4)) {
      // a tap: open the highlight under the pencil, otherwise leave a dot
      const [x, y] = norm(e);
      const hit = highlights.find(h => h.rects.some(r => pointInRect(x, y, r, 0.003)));
      if (hit) { p.onOpenHighlight(hit.id); return; }
    }
    if (g.kind === "hl") { highlightSwipe(g.pts); return; }
    // scratch-out: a tight zig-zag over existing ink erases it instead of drawing
    if (isScratchOut(px)) {
      const gone = inks.filter(ink => touches(px, toPx(ink.points), ERASER_RADIUS_PX)).map(i => i.id);
      if (gone.length) { p.onEraseInk(gone); return; }
    }
    const pts = g.pts.length === 1 ? [g.pts[0], [g.pts[0][0] + 0.0004, g.pts[0][1]] as [number, number]] : g.pts;
    p.onAddInk(pageNumber, pts, PEN_WIDTH);
  }

  // ---- highlighter: a Pencil swipe along text becomes a real text highlight ----
  function caretAt(cx: number, cy: number): { node: Node; offset: number } | null {
    const text = textRef.current;
    if (!text) return null;
    const d = document as Document & { caretRangeFromPoint?: (x: number, y: number) => Range | null; caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null };
    let node: Node | null = null, offset = 0;
    if (d.caretRangeFromPoint) { const r = d.caretRangeFromPoint(cx, cy); if (r) { node = r.startContainer; offset = r.startOffset; } }
    else if (d.caretPositionFromPoint) { const r = d.caretPositionFromPoint(cx, cy); if (r) { node = r.offsetNode; offset = r.offset; } }
    if (node && node.nodeType === Node.TEXT_NODE && text.contains(node)) return { node, offset };
    // fell between words: snap to the nearest piece of text on this page
    let best: HTMLElement | null = null, bd = Infinity;
    text.querySelectorAll<HTMLElement>("span").forEach(sp => {
      if (!sp.firstChild) return;
      const b = sp.getBoundingClientRect();
      const dx = cx < b.left ? b.left - cx : cx > b.right ? cx - b.right : 0;
      const dy = cy < b.top ? b.top - cy : cy > b.bottom ? cy - b.bottom : 0;
      const dist = Math.hypot(dx, dy * 1.5);
      if (dist < bd) { bd = dist; best = sp; }
    });
    const el = best as HTMLElement | null;
    if (!el || bd > 40 || !el.firstChild) return null;
    const b = el.getBoundingClientRect();
    return { node: el.firstChild, offset: cx < b.left + b.width / 2 ? 0 : (el.firstChild.textContent?.length ?? 0) };
  }
  function highlightSwipe(pts: [number, number][]) {
    const wrap = wrapRef.current;
    if (!wrap || pts.length < 2) return;
    const r = wrap.getBoundingClientRect();
    const at = (q: [number, number]) => caretAt(r.left + q[0] * r.width, r.top + q[1] * r.height);
    const a = at(pts[0]), b = at(pts[pts.length - 1]);
    if (!a || !b) return;
    const range = document.createRange();
    const cmp = (a.node === b.node) ? a.offset - b.offset : (a.node.compareDocumentPosition(b.node) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1);
    const [s0, e0] = cmp <= 0 ? [a, b] : [b, a];
    try { range.setStart(s0.node, s0.offset); range.setEnd(e0.node, e0.offset); } catch { return; }
    const str = range.toString().replace(/\s+/g, " ").trim();
    const rects = mergeRects(Array.from(range.getClientRects())
      .filter(c => c.width > 1 && c.height > 1)
      .map(c => ({ x: (c.left - r.left) / r.width, y: (c.top - r.top) / r.height, w: c.width / r.width, h: c.height / r.height })));
    if (!str || !rects.length) return;
    p.onHighlightText(pageNumber, rects, str);
  }

  // ---- one-shot clip: drag a box, then confirm ----
  function clipDown(e: React.PointerEvent<HTMLDivElement>) {
    if ((e.target as HTMLElement).closest(".clip-confirm")) return;
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* pointer already gone */ }
    const pt = norm(e);
    gesture.current = { kind: "clip", pts: [pt], start: pt };
    setClipReady(false);
    setClipBox({ x: pt[0], y: pt[1], w: 0, h: 0 });
  }
  function clipMove(e: React.PointerEvent<HTMLDivElement>) {
    const g = gesture.current;
    if (!g || g.kind !== "clip") return;
    setClipBox(rectFromPoints(g.start, norm(e)));
  }
  function clipUp(e: React.PointerEvent<HTMLDivElement>, cancelled = false) {
    const g = gesture.current;
    if (!g || g.kind !== "clip") return;
    gesture.current = null;
    const r = rectFromPoints(g.start, norm(e));
    if (cancelled || r.w * width < 24 || r.h * height < 24) { setClipBox(null); return; }
    setClipBox(r);
    setClipReady(true);
  }
  function confirmClip() {
    if (clipBox) p.onClip(pageNumber, clipBox);
    setClipBox(null); setClipReady(false);
  }
  function cancelClip() { setClipBox(null); setClipReady(false); p.onClipDone(); }

  function onTextClick(e: React.MouseEvent) {
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed) return;
    const [x, y] = norm(e);
    const hit = highlights.find(h => h.rects.some(r => pointInRect(x, y, r, 0.003)));
    p.onOpenHighlight(hit ? hit.id : null);
  }

  const open = highlights.find(h => h.id === p.openId) ?? null;
  const last = open ? open.rects[open.rects.length - 1] : null;

  return (
    <div className="page-wrap" ref={wrapRef} data-page={pageNumber}
      style={{ width, height, touchAction: p.fingerDraws ? "none" : undefined }}
      onPointerDown={inkDown} onPointerMove={inkMove}
      onPointerUp={e => inkUp(e)} onPointerCancel={e => inkUp(e, true)}>
      <canvas ref={canvasRef} />
      <div className="hl-layer">
        {highlights.map(h => h.rects.map((r, i) => (
          <div key={h.id + i} className={"hl" + (h.id === p.openId ? " open" : "")}
            style={{ left: `${r.x * 100}%`, top: `${r.y * 100}%`, width: `${r.w * 100}%`, height: `${r.h * 100}%`, background: h.color }} />
        )))}
        {highlights.filter(h => h.note).map(h => (
          <span key={h.id + "n"} className="note-dot" style={{ left: `${(h.rects[0].x + h.rects[0].w) * 100}%`, top: `${h.rects[0].y * 100}%` }} />
        ))}
      </div>
      <svg className="ink-layer" width={width} height={height}>
        {[...inks.map(i => ({ id: i.id, pts: i.points, color: i.color, width: i.width, hl: false })),
          ...(live ? [{ id: "live", pts: live, color: p.highlighter ? p.hlColor : p.penColor, width: PEN_WIDTH, hl: p.highlighter && gesture.current?.kind === "hl" }] : [])].map(s => (
          <path key={s.id} fill="none" stroke={s.color} strokeWidth={s.hl ? 16 : Math.max(1, s.width * width)}
            strokeOpacity={s.hl ? 0.4 : 1}
            strokeLinecap="round" strokeLinejoin="round"
            d={smoothPath(s.pts, width, height)} />
        ))}
      </svg>
      <div className="textLayer" ref={textRef} onClick={onTextClick} />
      {clipMode && (
        <div className="capture tool-clip" onPointerDown={clipDown} onPointerMove={clipMove}
          onPointerUp={e => clipUp(e)} onPointerCancel={e => clipUp(e, true)}>
          {clipBox && <div className="clip-box" style={{ left: `${clipBox.x * 100}%`, top: `${clipBox.y * 100}%`, width: `${clipBox.w * 100}%`, height: `${clipBox.h * 100}%` }} />}
          {clipBox && clipReady && (
            <div className="clip-confirm" style={{
              left: `${Math.min(clipBox.x * 100, 100 - (170 / width) * 100)}%`,
              top: clipBox.y + clipBox.h > 0.9 ? `calc(${clipBox.y * 100}% - 48px)` : `calc(${(clipBox.y + clipBox.h) * 100}% + 8px)`
            }}>
              <button className="primary" onClick={confirmClip}>Add to workspace</button>
              <button aria-label="Cancel clip" onClick={cancelClip}>✕</button>
            </div>
          )}
        </div>
      )}
      {open && last && (
        <div className="hl-popover" style={{
          left: Math.max(4, Math.min(width - 252, last.x * width)),
          top: (last.y + last.h) * height + 8
        }}>
          <div className="pop-row">
            {HIGHLIGHT_COLORS.map(c => (
              <button key={c} className={"swatch" + (c === open.color ? " on" : "")} style={{ background: c }}
                aria-label="Change colour" onClick={() => p.onUpdateHighlight(open.id, { color: c })} />
            ))}
            <button className="pop-close" aria-label="Close" onClick={() => p.onOpenHighlight(null)}>×</button>
          </div>
          <textarea placeholder="Add a note…" value={open.note}
            onChange={e => p.onUpdateHighlight(open.id, { note: e.target.value })} />
          <div className="pop-row">
            <button onClick={() => p.onSendToBoard(open)}>→ Workspace</button>
            <button className="danger" onClick={() => p.onDeleteAnnotation(open.id)}>Delete</button>
          </div>
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------ scrolling document */
interface Props extends PageCallbacks {
  pdf: PDFDocumentProxy;
  zoom: number;
  minZoom: number;
  maxZoom: number;
  annotations: Annotation[];
  nav: NavRequest | null;                 // ask the viewer to scroll to a page
  onPageChange: (page: number) => void;   // reports the page at the top while scrolling
  onSelection: (s: PageSelection | null) => void;
  onZoom: (zoom: number) => void;
}

/** A point of the document expressed relative to a page, so it can be restored after the layout changes. */
interface Anchor { idx: number; frac: number; xfrac: number; fx: number; fy: number }

export function PdfViewer(props: Props) {
  const { pdf, zoom, nav, annotations } = props;
  const scroller = useRef<HTMLDivElement>(null);
  const pagesRef = useRef<HTMLDivElement>(null);
  const [sizes, setSizes] = useState<{ w: number; h: number }[] | null>(null);
  const cb = useRef(props);
  cb.current = props;
  const handledNav = useRef(0);
  const lastReported = useRef(0);
  const snap = useRef<Anchor | null>(null);        // viewport centre, kept up to date while scrolling
  const pinchAnchor = useRef<Anchor | null>(null);
  const prevZoom = useRef(zoom);
  const emitSel = useRef<() => void>(() => {});

  // 1. Measure every page (cheap) so the scrollbar and page positions are exact from the start.
  useEffect(() => {
    let cancelled = false;
    setSizes(null);
    handledNav.current = 0;
    (async () => {
      const out: { w: number; h: number }[] = [];
      for (let i = 1; i <= pdf.numPages; i += 40) {
        const nums = Array.from({ length: Math.min(40, pdf.numPages - i + 1) }, (_, k) => i + k);
        const batch = await Promise.all(nums.map(async n => {
          const v = (await pdf.getPage(n)).getViewport({ scale: 1 });
          return { w: v.width, h: v.height };
        }));
        if (cancelled) return;
        out.push(...batch);
      }
      setSizes(out);
    })().catch(e => { if (!cancelled) { console.error(e); cb.current.onError("Could not read PDF pages"); } });
    return () => { cancelled = true; };
  }, [pdf]);

  // top offset of each page (px) at the current zoom
  const tops = useMemo(() => {
    if (!sizes) return [];
    let y = PAD_TOP;
    return sizes.map(s => { const t = y; y += s.h * zoom + GAP; return t; });
  }, [sizes, zoom]);

  const byPage = useMemo(() => {
    const m = new Map<number, Annotation[]>();
    for (const a of annotations) { const l = m.get(a.page); if (l) l.push(a); else m.set(a.page, [a]); }
    return m;
  }, [annotations]);

  const pageAt = (y: number) => {
    let lo = 0, hi = tops.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (tops[mid] <= y) lo = mid; else hi = mid - 1; }
    return lo;
  };
  const anchorAt = (fx: number, fy: number): Anchor | null => {
    const el = scroller.current;
    if (!el || !sizes || !tops.length) return null;
    const cy = el.scrollTop + fy, cx = el.scrollLeft + fx;
    const idx = pageAt(cy);
    return { idx, frac: (cy - tops[idx]) / (sizes[idx].h * zoom), xfrac: cx / Math.max(1, el.scrollWidth), fx, fy };
  };

  // 2. Scroll to a requested page (open, search hit, page jump, card link).
  useEffect(() => {
    const el = scroller.current;
    if (!el || !sizes || !nav || nav.n === handledNav.current) return;
    handledNav.current = nav.n;
    el.scrollTop = Math.max(0, (tops[nav.page - 1] ?? 0) - 8);
    lastReported.current = nav.page;
  }, [nav, sizes, tops]);

  // 3. After zooming, keep the same spot under the fingers (pinch) or in the middle (buttons).
  useLayoutEffect(() => {
    const el = scroller.current;
    if (zoom === prevZoom.current) return;
    prevZoom.current = zoom;
    const a = pinchAnchor.current ?? snap.current;
    pinchAnchor.current = null;
    if (!el || !a || !sizes || !tops.length) return;
    el.scrollTop = tops[a.idx] + a.frac * sizes[a.idx].h * zoom - a.fy;
    el.scrollLeft = a.xfrac * el.scrollWidth - a.fx;
  }, [zoom, sizes, tops]);

  // 4. Report which page is at the top, keep the zoom anchor fresh, and move the selection bar.
  function onScroll() {
    const el = scroller.current;
    if (!el || !tops.length) return;
    snap.current = anchorAt(el.clientWidth / 2, el.clientHeight / 2);
    const idx = pageAt(el.scrollTop + TOP_PROBE);
    if (idx + 1 !== lastReported.current) { lastReported.current = idx + 1; props.onPageChange(idx + 1); }
    emitSel.current();
  }

  // 5. Text selection -> rectangles relative to the page it started on.
  useEffect(() => {
    const handler = () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) { cb.current.onSelection(null); return; }
      const range = sel.getRangeAt(0);
      const startEl = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement;
      const wrap = startEl?.closest<HTMLElement>(".page-wrap");
      if (!wrap || !scroller.current?.contains(wrap)) { cb.current.onSelection(null); return; }
      const base = wrap.getBoundingClientRect();
      if (!base.width || !base.height) return;
      const client = Array.from(range.getClientRects())
        .filter(r => r.top + r.height / 2 >= base.top && r.top + r.height / 2 <= base.bottom);   // ignore other pages
      const rects = mergeRects(client.map(r => ({ x: (r.left - base.left) / base.width, y: (r.top - base.top) / base.height, w: r.width / base.width, h: r.height / base.height })));
      const str = sel.toString().replace(/\s+/g, " ").trim();
      const lastRect = client[client.length - 1];
      if (!rects.length || !str || !lastRect) { cb.current.onSelection(null); return; }
      const bottom = Math.max(...client.map(r => r.bottom));
      cb.current.onSelection({ page: Number(wrap.dataset.page), rects, text: str, anchor: { x: lastRect.left + lastRect.width / 2, y: bottom } });
    };
    emitSel.current = () => { const s = window.getSelection(); if (s && !s.isCollapsed) handler(); };
    document.addEventListener("selectionchange", handler);
    return () => document.removeEventListener("selectionchange", handler);
  }, []);

  // 6. Touch: the pencil never scrolls or selects (it draws); two fingers pinch-zoom the document.
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    let g: null | { d0: number; zoom0: number; k: number; cx: number; cy: number; anchor: Anchor | null } = null;
    const dist = (t: TouchList) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
    const stylus = (list: TouchList) => Array.from(list).some(t => (t as unknown as { touchType?: string }).touchType === "stylus");
    const onStart = (e: TouchEvent) => {
      if (stylus(e.changedTouches)) {
        if (!(e.target as HTMLElement).closest(INTERACTIVE)) e.preventDefault();   // pencil must not scroll/select
        return;
      }
      if (e.touches.length === 2 && !g) {
        const r = el.getBoundingClientRect();
        const cx = (e.touches[0].clientX + e.touches[1].clientX) / 2 - r.left;
        const cy = (e.touches[0].clientY + e.touches[1].clientY) / 2 - r.top;
        g = { d0: dist(e.touches), zoom0: cb.current.zoom, k: 1, cx, cy, anchor: anchorAt(cx, cy) };
        const p = pagesRef.current;
        if (p) { p.style.transformOrigin = `${el.scrollLeft + cx}px ${el.scrollTop + cy}px`; p.style.willChange = "transform"; }
      }
    };
    const onMove = (e: TouchEvent) => {
      if (stylus(e.changedTouches)) { if (e.cancelable && !(e.target as HTMLElement).closest(INTERACTIVE)) e.preventDefault(); return; }
      if (!g || e.touches.length !== 2) return;
      e.preventDefault();
      const { minZoom, maxZoom } = cb.current;
      g.k = Math.min(maxZoom / g.zoom0, Math.max(minZoom / g.zoom0, dist(e.touches) / g.d0));
      const p = pagesRef.current;
      if (p) p.style.transform = `scale(${g.k})`;
    };
    const onEnd = (e: TouchEvent) => {
      if (!g || e.touches.length >= 2) return;
      const done = g; g = null;
      const p = pagesRef.current;
      if (p) { p.style.transform = ""; p.style.transformOrigin = ""; p.style.willChange = ""; }
      const next = Math.round(done.zoom0 * done.k * 100) / 100;
      if (Math.abs(next - done.zoom0) > 0.01) { pinchAnchor.current = done.anchor; cb.current.onZoom(next); }
    };
    // trackpad pinch on desktop arrives as ctrl+wheel
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      const r = el.getBoundingClientRect();
      const { zoom: z, minZoom, maxZoom } = cb.current;
      const next = Math.round(Math.min(maxZoom, Math.max(minZoom, z * Math.exp(-e.deltaY * 0.01))) * 100) / 100;
      if (next !== z) { pinchAnchor.current = anchorAt(e.clientX - r.left, e.clientY - r.top); cb.current.onZoom(next); }
    };
    el.addEventListener("touchstart", onStart, { passive: false });
    el.addEventListener("touchmove", onMove, { passive: false });
    el.addEventListener("touchend", onEnd);
    el.addEventListener("touchcancel", onEnd);
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      el.removeEventListener("touchstart", onStart); el.removeEventListener("touchmove", onMove);
      el.removeEventListener("touchend", onEnd); el.removeEventListener("touchcancel", onEnd);
      el.removeEventListener("wheel", onWheel);
    };
    // anchorAt reads the latest sizes/tops through refs below
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sizes, tops, zoom]);

  return (
    <div className="pdf-stage" ref={scroller} onScroll={onScroll}>
      {!sizes ? <div className="pages-loading">Loading pages…</div> : (
        <div className="pages" ref={pagesRef}>
          {sizes.map((s, i) => (
            <PageView key={i} {...props} pdf={pdf} pageNumber={i + 1} zoom={zoom}
              width={s.w * zoom} height={s.h * zoom}
              annotations={byPage.get(i + 1) ?? []} scrollerRef={scroller} />
          ))}
        </div>
      )}
    </div>
  );
}

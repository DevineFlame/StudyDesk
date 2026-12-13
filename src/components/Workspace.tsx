import { useEffect, useMemo, useRef, useState } from "react";
import { isScratchOut, touches, smoothPathPx } from "../lib/ink";
import type { Board, BoardItem, InkItem, InkStroke } from "../db";
import { newId } from "../lib/geometry";
import { findFreeSpot, setVisibleSize, tidyItems } from "../lib/board";

interface Props {
  board: Board;
  list: { id: string; name: string; count?: number }[];
  update: (fn: (b: Board) => Board) => void;
  onSwitch: (id: string) => void;
  onNew: () => void;
  onRename: () => void;
  onDelete: () => void;
  onExport: () => void;
  onImport: (file: File) => void;
  onJump: (docId: string, page: number) => void;
  full?: boolean;
  onToggleFull?: () => void;
  onBack?: () => void;
  onExportPdf: () => void;
}

const MIN_SCALE = 0.3, MAX_SCALE = 3;
const CARD_CHROME = 56;   // header + source bar around an image card

function ImageBody({ blob }: { blob: Blob }) {
  const url = useMemo(() => URL.createObjectURL(blob), [blob]);
  useEffect(() => () => URL.revokeObjectURL(url), [url]);
  return <img src={url} alt="Clip from PDF" draggable={false} />;
}


const INK_COLORS = ["#222222", "#1c64f2", "#e03131"];
const INK_WIDTH = 2.4;
const ERASE_RADIUS = 14;

/** A handwriting card: the strokes are stored as vectors, so your real handwriting is kept. */
function InkBody({ item, scale, onChange }: { item: InkItem; scale: number; onChange: (strokes: InkStroke[]) => void }) {
  const surface = useRef<HTMLDivElement>(null);
  const [color, setColor] = useState(INK_COLORS[0]);
  const [erase, setErase] = useState(false);
  const [live, setLive] = useState<[number, number][] | null>(null);
  const g = useRef<null | { kind: "pen" | "eraser"; pts: [number, number][] }>(null);
  const penSeen = useRef(false);
  const strokes = useRef(item.strokes);
  strokes.current = item.strokes;

  // The Pencil must only draw: stop Safari from starting a text selection / callout ("Copy, Look Up, Translate…")
  // or scrolling when the Pencil rests or pauses on the card.
  useEffect(() => {
    const el = surface.current;
    if (!el) return;
    const stop = (e: Event) => e.preventDefault();
    const touch = (e: TouchEvent) => {
      if (Array.from(e.touches).concat(Array.from(e.changedTouches)).some(t => (t as unknown as { touchType?: string }).touchType === "stylus")) e.preventDefault();
    };
    el.addEventListener("touchstart", touch, { passive: false });
    el.addEventListener("touchmove", touch, { passive: false });
    el.addEventListener("contextmenu", stop);
    el.addEventListener("selectstart", stop);
    el.addEventListener("dragstart", stop);
    return () => {
      el.removeEventListener("touchstart", touch); el.removeEventListener("touchmove", touch);
      el.removeEventListener("contextmenu", stop); el.removeEventListener("selectstart", stop); el.removeEventListener("dragstart", stop);
    };
  }, []);

  const local = (e: React.PointerEvent): [number, number] => {
    const r = surface.current!.getBoundingClientRect();
    return [(e.clientX - r.left) / scale, (e.clientY - r.top) / scale];
  };
  function eraseAt(pt: [number, number]) {
    const keep = strokes.current.filter(st => !touches([pt], st.pts, ERASE_RADIUS));
    if (keep.length !== strokes.current.length) { strokes.current = keep; onChange(keep); }
  }
  function down(e: React.PointerEvent<HTMLDivElement>) {
    if (e.pointerType === "pen") penSeen.current = true;
    if (e.pointerType === "touch" && penSeen.current) return;   // palm rejection
    e.preventDefault();
    e.stopPropagation();
    window.getSelection()?.removeAllRanges();
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* pointer already gone */ }
    const kind = erase || (e.pointerType === "pen" && (e.buttons & 32) !== 0) ? "eraser" : "pen";
    const pt = local(e);
    g.current = { kind, pts: [pt] };
    if (kind === "pen") setLive([pt]); else eraseAt(pt);
  }
  function move(e: React.PointerEvent<HTMLDivElement>) {
    const d = g.current;
    if (!d) return;
    const pt = local(e);
    if (d.kind === "eraser") { eraseAt(pt); return; }
    // every sample the Pencil produced since the last event (smoother, no corners)
    const native = e.nativeEvent as PointerEvent;
    const evs = typeof native.getCoalescedEvents === "function" ? native.getCoalescedEvents() : [];
    const r = surface.current!.getBoundingClientRect();
    const samples: [number, number][] = evs.length ? evs.map(c => [(c.clientX - r.left) / scale, (c.clientY - r.top) / scale]) : [pt];
    for (const q of samples) {
      const last = d.pts[d.pts.length - 1];
      if (Math.hypot(q[0] - last[0], q[1] - last[1]) < 0.8 / scale) continue;
      d.pts.push(q);
    }
    setLive([...d.pts]);
  }
  function up(cancel = false) {
    const d = g.current;
    g.current = null;
    if (!d) return;
    if (d.kind === "pen") {
      if (!cancel && isScratchOut(d.pts)) {
        const keep = strokes.current.filter(st => !touches(d.pts, st.pts, ERASE_RADIUS));
        if (keep.length !== strokes.current.length) { strokes.current = keep; onChange(keep); setLive(null); return; }
      }
      if (!cancel) {
        const pts = d.pts.length === 1 ? [d.pts[0], [d.pts[0][0] + 0.5, d.pts[0][1]] as [number, number]] : d.pts;
        onChange([...strokes.current, { color, width: INK_WIDTH, pts }]);
      }
      setLive(null);
    }
  }
  const all = live ? [...item.strokes, { color, width: INK_WIDTH, pts: live }] : item.strokes;

  return (
    <div className="ink-body">
      <div className="ink-tools" onPointerDown={e => e.stopPropagation()}>
        <button onClick={() => setErase(v => !v)} aria-label="Switch between pen and eraser">{erase ? "⌫ Eraser" : "✎ Pen"} ⇄</button>
        {INK_COLORS.map(c => (
          <button key={c} className={"swatch round" + (c === color && !erase ? " on" : "")} style={{ background: c }}
            aria-label="Ink colour" onClick={() => { setColor(c); setErase(false); }} />
        ))}
        <button aria-label="Undo stroke" disabled={!item.strokes.length} onClick={() => onChange(item.strokes.slice(0, -1))}>↶</button>
        <button aria-label="Clear handwriting" disabled={!item.strokes.length} onClick={() => onChange([])}>Clear</button>
      </div>
      <div className="ink-surface" ref={surface}
        onPointerDown={down} onPointerMove={move} onPointerUp={() => up()} onPointerCancel={() => up(true)}>
        <svg width="100%" height="100%">
          {all.map((st, i) => (
            <path key={i} fill="none" stroke={st.color} strokeWidth={st.width} strokeLinecap="round" strokeLinejoin="round"
              d={smoothPathPx(st.pts)} />
          ))}
        </svg>
      </div>
    </div>
  );
}

export function Workspace({ board, list, update, onSwitch, onNew, onRename, onDelete, onExport, onImport, onJump, full, onToggleFull, onBack, onExportPdf }: Props) {
  const boardRef = useRef<HTMLDivElement>(null);
  const importRef = useRef<HTMLInputElement>(null);
  const [menu, setMenu] = useState(false);
  const pinching = useRef(false);
  const drag = useRef<null | {
    kind: "pan" | "move" | "resize"; id?: string; sx: number; sy: number;
    ox: number; oy: number; ow: number; oh: number; aspect?: number;
  }>(null);
  const { view } = board;
  const boardView = useRef(view); boardView.current = view;
  const updateRef = useRef(update); updateRef.current = update;

  const patchItem = (id: string, patch: Partial<BoardItem>) =>
    update(b => ({ ...b, items: b.items.map(i => (i.id === id ? ({ ...i, ...patch } as BoardItem) : i)) }));

  function bringToFront(id: string) {
    update(b => {
      const top = b.items.reduce((m, i) => Math.max(m, i.z), 0);
      const cur = b.items.find(i => i.id === id);
      if (!cur || cur.z === top) return b;
      return { ...b, items: b.items.map(i => (i.id === id ? { ...i, z: top + 1 } : i)) };
    });
  }

  function begin(e: React.PointerEvent, kind: "pan" | "move" | "resize", item?: BoardItem) {
    e.stopPropagation();
    if (drag.current) return;   // a second finger must not hijack the drag
    try { (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); } catch { /* pointer already gone */ }
    if (item) bringToFront(item.id);
    drag.current = {
      kind, id: item?.id, sx: e.clientX, sy: e.clientY,
      ox: kind === "pan" ? view.x : item?.x ?? 0, oy: kind === "pan" ? view.y : item?.y ?? 0,
      ow: item?.w ?? 0, oh: item?.h ?? 0,
      aspect: item?.type === "image" ? item.aspect : undefined
    };
  }
  function moveDrag(e: React.PointerEvent) {
    const d = drag.current;
    if (!d || pinching.current) return;
    const dx = e.clientX - d.sx, dy = e.clientY - d.sy;
    if (d.kind === "pan") update(b => ({ ...b, view: { ...b.view, x: d.ox + dx, y: d.oy + dy } }));
    else if (d.kind === "move") patchItem(d.id!, { x: d.ox + dx / view.scale, y: d.oy + dy / view.scale });
    else {
      const w = Math.max(120, d.ow + dx / view.scale);
      const h = d.aspect ? w / d.aspect + CARD_CHROME : Math.max(80, d.oh + dy / view.scale);
      patchItem(d.id!, { w, h });
    }
  }
  const endDrag = () => { drag.current = null; };

  function zoomBy(factor: number, cx?: number, cy?: number) {
    const el = boardRef.current;
    const rect = el?.getBoundingClientRect();
    const px = cx ?? (rect ? rect.width / 2 : 0), py = cy ?? (rect ? rect.height / 2 : 0);
    update(b => {
      const s = Math.min(MAX_SCALE, Math.max(MIN_SCALE, b.view.scale * factor));
      const k = s / b.view.scale;
      // keep the point under (px,py) fixed while zooming
      return { ...b, view: { scale: s, x: px - (px - b.view.x) * k, y: py - (py - b.view.y) * k } };
    });
  }

  useEffect(() => {
    const el = boardRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setVisibleSize(el.clientWidth, el.clientHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // React's onWheel is passive; a native listener lets us stop the page from scrolling/zooming.
  useEffect(() => {
    const el = boardRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      if (e.ctrlKey) {
        const r = el.getBoundingClientRect();
        zoomBy(Math.exp(-e.deltaY * 0.01), e.clientX - r.left, e.clientY - r.top);
      } else update(b => ({ ...b, view: { ...b.view, x: b.view.x - e.deltaX, y: b.view.y - e.deltaY } }));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  });

  // two-finger pinch on the board: zoom around the fingers (and follow them while panning)
  useEffect(() => {
    const el = boardRef.current;
    if (!el) return;
    let g: null | { d0: number; v: Board["view"]; cx: number; cy: number } = null;
    const dist = (t: TouchList) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
    const mid = (t: TouchList) => { const r = el.getBoundingClientRect(); return [(t[0].clientX + t[1].clientX) / 2 - r.left, (t[0].clientY + t[1].clientY) / 2 - r.top]; };
    const onStart = (e: TouchEvent) => {
      if (e.touches.length !== 2) return;
      const [cx, cy] = mid(e.touches);
      g = { d0: dist(e.touches), v: { ...boardView.current }, cx, cy };
      pinching.current = true; drag.current = null;
    };
    const onMove = (e: TouchEvent) => {
      if (!g || e.touches.length !== 2) return;
      e.preventDefault();
      const [mx, my] = mid(e.touches);
      const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, g.v.scale * dist(e.touches) / g.d0));
      const k = scale / g.v.scale;
      updateRef.current(b => ({ ...b, view: { scale, x: mx - (g!.cx - g!.v.x) * k, y: my - (g!.cy - g!.v.y) * k } }));
    };
    const onEnd = (e: TouchEvent) => { if (e.touches.length < 2) { g = null; setTimeout(() => { pinching.current = false; }, 50); } };
    el.addEventListener("touchstart", onStart, { passive: true });
    el.addEventListener("touchmove", onMove, { passive: false });
    el.addEventListener("touchend", onEnd); el.addEventListener("touchcancel", onEnd);
    return () => {
      el.removeEventListener("touchstart", onStart); el.removeEventListener("touchmove", onMove);
      el.removeEventListener("touchend", onEnd); el.removeEventListener("touchcancel", onEnd);
    };
  }, []);

  function addTextBox() {
    update(b => {
      const z = b.items.reduce((m, i) => Math.max(m, i.z), 0) + 1;
      const { x, y } = findFreeSpot(b, 240, 150);
      return { ...b, items: [...b.items, { id: newId(), type: "text", text: "", w: 240, h: 150, z, x, y }] };
    });
  }

  function addInkCard() {
    update(b => {
      const z = b.items.reduce((m, i) => Math.max(m, i.z), 0) + 1;
      const { x, y } = findFreeSpot(b, 320, 240);
      return { ...b, items: [...b.items, { id: newId(), type: "ink", strokes: [], w: 320, h: 240, z, x, y }] };
    });
  }

  const removeItem = (id: string) => update(b => ({ ...b, items: b.items.filter(i => i.id !== id) }));

  return (
    <div className="ws">
      <div className="ws-bar">
        {onBack && <button className="text-button" onClick={onBack}>← Library</button>}
        <select aria-label="Choose workspace" value={board.id} onChange={e => onSwitch(e.target.value)}>
          {list.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
        </select>
        <button className="primary" onClick={addTextBox} aria-label="Add text box">＋ Text</button>
        <button className="primary" onClick={addInkCard} aria-label="Add handwriting card">✎ Write</button>
        <span className="spacer" />
        <button aria-label="Zoom workspace out" onClick={() => zoomBy(1 / 1.2)}>−</button>
        <span className="ws-zoom">{Math.round(view.scale * 100)}%</span>
        <button aria-label="Zoom workspace in" onClick={() => zoomBy(1.2)}>＋</button>
        {onToggleFull && <button aria-label={full ? "Back to reader and workspace" : "Workspace full page"} title={full ? "Back to split view" : "Full page"} onClick={onToggleFull}>{full ? "⤡" : "⤢"}</button>}
        <div className="menu-wrap">
          <button aria-label="Workspace menu" aria-expanded={menu} onClick={() => setMenu(m => !m)}>⋯</button>
          {menu && (
            <div className="menu" onClick={() => setMenu(false)}>
              <button onClick={onNew}>New workspace</button>
              <button onClick={onRename}>Rename</button>
              <button onClick={() => update(b => ({ ...b, view: { x: 0, y: 0, scale: 1 } }))}>Reset view</button>
              <button onClick={() => update(b => tidyItems(b))}>Tidy up cards</button>
              <button onClick={onExportPdf}>Export as PDF</button>
              <button onClick={onExport}>Backup (.json)</button>
              <button onClick={() => importRef.current?.click()}>Import…</button>
              <button className="danger" onClick={onDelete}>Delete workspace</button>
            </div>
          )}
        </div>
        <input ref={importRef} hidden type="file" accept=".json,application/json"
          onChange={e => { const f = e.target.files?.[0]; e.target.value = ""; if (f) onImport(f); }} />
      </div>

      <div className="board" ref={boardRef}
        style={{ backgroundPosition: `${view.x}px ${view.y}px`, backgroundSize: `${24 * view.scale}px ${24 * view.scale}px` }}
        onPointerDown={e => { setMenu(false); if (e.target === e.currentTarget || (e.target as HTMLElement).classList.contains("plane")) begin(e, "pan"); }}
        onPointerMove={moveDrag} onPointerUp={endDrag} onPointerCancel={endDrag}>
        <div className="plane" style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }}>
          {board.items.map(item => (
            <div key={item.id} className={"card card-" + item.type}
              style={{ left: item.x, top: item.y, width: item.w, height: item.h, zIndex: item.z,
                borderTopColor: item.type === "excerpt" ? item.color : undefined }}
              onPointerDown={() => bringToFront(item.id)}>
              <div className="card-head" onPointerDown={e => begin(e, "move", item)}
                onPointerMove={moveDrag} onPointerUp={endDrag} onPointerCancel={endDrag}>
                <span className="grip">⠿</span>
                <span className="card-kind">{item.type === "text" ? "Note" : item.type === "excerpt" ? "Excerpt" : item.type === "ink" ? "Handwriting" : "Clip"}</span>
                <button className="card-x" aria-label="Delete card"
                  onPointerDown={e => e.stopPropagation()} onClick={() => removeItem(item.id)}>×</button>
              </div>
              <div className="card-body">
                {item.type === "image"
                  ? <ImageBody blob={item.image} />
                  : item.type === "ink"
                  ? <InkBody item={item} scale={view.scale} onChange={strokes => patchItem(item.id, { strokes })} />
                  : <textarea value={item.text} placeholder={item.type === "text" ? "Type your note…" : ""}
                      onChange={e => patchItem(item.id, { text: e.target.value })} />}
              </div>
              {(item.type === "excerpt" || item.type === "image") && (
                <button className="card-src" onClick={() => onJump(item.docId, item.page)}
                  title={`Open ${item.docName} at page ${item.page}`}>
                  p. {item.page} · {item.docName}
                </button>
              )}
              <div className="resize" aria-label="Resize card"
                onPointerDown={e => begin(e, "resize", item)}
                onPointerMove={moveDrag} onPointerUp={endDrag} onPointerCancel={endDrag} />
            </div>
          ))}
        </div>
        {board.items.length === 0 && (
          <div className="ws-empty">
            <h3>Your workspace</h3>
            <p>Select text in the PDF and tap <b>→ Workspace</b>, use <b>Clip</b> to capture part of a page, or add a text box. Drag the empty background to slide around. Everything saves automatically.</p>
          </div>
        )}
      </div>
    </div>
  );
}

import { saveBlob, safeName } from "./lib/download";
import { exportAll, importAll, lastBackup, markBackedUp } from "./lib/backup";
import { annotatedPdf, boardPdf } from "./lib/exportPdf";
import { useCallback, useEffect, useRef, useState } from "react";
// The "legacy" build runs on older iPadOS/Safari versions (the default build needs
// newer JS features such as Promise.withResolvers, which are missing before Safari 17.4).
import * as pdfjsLib from "pdfjs-dist/legacy/build/pdf.mjs";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { db, requestPersistentStorage, type Annotation, type DocumentRecord, type HighlightAnnotation, type NRect } from "./db";
import { PdfViewer, HIGHLIGHT_COLORS, type NavRequest, type PageSelection } from "./components/PdfViewer";
import { Workspace } from "./components/Workspace";
import { useBoards } from "./hooks/useBoards";
import { clipRegion } from "./lib/clip";
import { newId } from "./lib/geometry";

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
  "pdfjs-dist/legacy/build/pdf.worker.min.mjs",
  import.meta.url
).toString();

type SearchHit = { page: number; text: string };

const MIN_ZOOM = 0.4;
const MAX_ZOOM = 4;
const PEN_COLORS = ["#222222", "#1c64f2", "#e03131"];

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "";
}

export default function App() {
  const [documents, setDocuments] = useState<DocumentRecord[]>([]);
  const [active, setActive] = useState<DocumentRecord | null>(null);
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null);
  const [page, setPage] = useState(1);
  const [pageDraft, setPageDraft] = useState("1");
  const [nav, setNav] = useState<NavRequest | null>(null);
  const navSeq = useRef(0);
  const [totalPages, setTotalPages] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [status, setStatus] = useState("Ready");
  const [search, setSearch] = useState("");
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [searching, setSearching] = useState(false);
  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  const [undoIds, setUndoIds] = useState<string[]>([]);
  // No tool toggles: the pencil always draws, a finger scrolls/selects. These are short-lived helpers.
  const [eraser, setEraser] = useState(false);
  const [eraseTick, setEraseTick] = useState(0);
  const [clipMode, setClipMode] = useState(false);
  const [fingerDraws, setFingerDraws] = useState(() => { try { return localStorage.getItem("studydesk.fingerDraws") === "1"; } catch { return false; } });
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [tool, setTool] = useState<"pen" | "hl">(() => { try { return localStorage.getItem("studydesk.tool") === "hl" ? "hl" : "pen"; } catch { return "pen"; } });
  const [wsFull, setWsFull] = useState(false);
  const [wsOnly, setWsOnly] = useState(false);     // workspace opened from the home screen, without a PDF
  const [readerMenu, setReaderMenu] = useState(false);
  const [backedUpAt, setBackedUpAt] = useState(lastBackup());
  const restoreRef = useRef<HTMLInputElement>(null);
  const [palPos, setPalPos] = useState<{ x: number; y: number } | null>(() => {
    try { const v = JSON.parse(localStorage.getItem("studydesk.palettePos") || "null"); return v && typeof v.x === "number" ? v : null; } catch { return null; }
  });
  const palRef = useRef<HTMLDivElement>(null);
  const palDrag = useRef<null | { dx: number; dy: number }>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [penColor, setPenColor] = useState(PEN_COLORS[0]);
  const [hlColor, setHlColor] = useState(HIGHLIGHT_COLORS[0]);
  const [openHl, setOpenHl] = useState<string | null>(null);
  const [selection, setSelection] = useState<PageSelection | null>(null);
  const selRef = useRef<PageSelection | null>(null);
  const selTimer = useRef<number | undefined>(undefined);
  const [split, setSplit] = useState(() => {
    try { return Math.min(0.8, Math.max(0.25, Number(localStorage.getItem("studydesk.split")) || 0.55)); } catch { return 0.55; }
  });
  const [wsOpen, setWsOpen] = useState(true);
  const workspaceRef = useRef<HTMLElement>(null);
  const boards = useBoards();
  // In-page dialogs (window.confirm/prompt are unavailable in some embedded views and feel out of place on iPad)
  const [dialog, setDialog] = useState<null | { message: string; input: boolean; value: string; ok: string; resolve: (v: string | boolean | null) => void }>(null);
  const askConfirm = (message: string, ok = "Delete") =>
    new Promise<boolean>(resolve => setDialog({ message, input: false, value: "", ok, resolve: v => resolve(v === true) }));
  const askText = (message: string, value: string) =>
    new Promise<string | null>(resolve => setDialog({ message, input: true, value, ok: "Save", resolve: v => resolve(typeof v === "string" ? v : null) }));
  const closeDialog = (result: string | boolean | null) => { dialog?.resolve(result); setDialog(null); };
  const fileInputRef = useRef<HTMLInputElement>(null);
  const pdfRef = useRef<PDFDocumentProxy | null>(null);
  const openSeq = useRef(0);   // guards against out-of-order async opens
  const searchSeq = useRef(0); // lets a running search be abandoned

  const activeId = active?.id ?? null;

  const refreshLibrary = useCallback(async () => {
    const rows = await db.documents.orderBy("lastOpenedAt").reverse().toArray();
    setDocuments(rows);
  }, []);

  useEffect(() => {
    void refreshLibrary();
    void requestPersistentStorage();
    return () => { void pdfRef.current?.destroy(); };
  }, [refreshLibrary]);

  /** Release the current PDF (worker memory) and reset reader state. */
  const closeDocument = useCallback(() => {
    openSeq.current++;
    searchSeq.current++;
    void pdfRef.current?.destroy();
    pdfRef.current = null;
    setActive(null);
    setPdf(null);
    setTotalPages(0);
    setHits([]);
    setSearch("");
    setSearching(false);
    setAnnotations([]);
    setUndoIds([]);
    setOpenHl(null);
    setPage(1);
    setPageDraft("1");
    setNav(null);
  }, []);

  async function openDocument(record: DocumentRecord, pageOverride?: number) {
    setWsOnly(false);
    const seq = ++openSeq.current;
    searchSeq.current++;
    try {
      setStatus("Opening PDF…");
      // Re-read from the database: the copy held in React state can be stale
      // (it would not know the page you were last reading).
      const fresh = (await db.documents.get(record.id)) ?? record;
      const bytes = await fresh.file.arrayBuffer();
      const task = pdfjsLib.getDocument({ data: new Uint8Array(bytes) });
      const loaded = await task.promise;
      if (seq !== openSeq.current) { void loaded.destroy(); return; }

      void pdfRef.current?.destroy();
      pdfRef.current = loaded;
      const startPage = Math.min(Math.max(pageOverride ?? (fresh.lastPage || 1), 1), loaded.numPages);
      const anns = await db.annotations.where("docId").equals(fresh.id).toArray();
      if (seq !== openSeq.current) { void loaded.destroy(); return; }
      setHits([]);
      setSearch("");
      setSearching(false);
      setAnnotations(anns);
      setUndoIds([]);
      setOpenHl(null);
      setSelection(null);
      selRef.current = null;
      setEraser(false);
      setClipMode(false);
      setSearchOpen(false);
      setPdf(loaded);
      setActive(fresh);
      setTotalPages(loaded.numPages);
      setPage(startPage);
      setPageDraft(String(startPage));
      setNav({ page: startPage, n: ++navSeq.current });
      setStatus("Ready");
      await db.documents.update(fresh.id, { lastOpenedAt: Date.now() });
      await refreshLibrary();
    } catch (error) {
      console.error(error);
      if (seq === openSeq.current) setStatus("Could not open this PDF");
    }
  }

  async function importFiles(fileList: File[]) {
    let lastImported: DocumentRecord | null = null;
    for (const file of fileList) {
      const looksLikePdf = file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf");
      // Real PDFs start with "%PDF-" within the first kilobyte.
      const header = looksLikePdf ? await file.slice(0, 1024).text() : "";
      if (!looksLikePdf || !header.includes("%PDF-")) {
        setStatus(`${file.name} is not a valid PDF`);
        continue;
      }
      const record: DocumentRecord = {
        id: newId(),
        name: file.name,
        file,
        addedAt: Date.now(),
        lastOpenedAt: Date.now(),
        lastPage: 1
      };
      try {
        await db.documents.add(record);
        lastImported = record;
      } catch (error) {
        console.error(error);
        setStatus(
          errorName(error) === "QuotaExceededError"
            ? "Storage is full. Delete a PDF to free up space."
            : "Could not save this PDF on the device"
        );
        break;
      }
    }
    await refreshLibrary();
    if (lastImported) await openDocument(lastImported);
  }

  // Remember where the reader stopped, per document.
  useEffect(() => {
    if (!pdf || !activeId) return;
    void db.documents.update(activeId, { lastPage: page });
  }, [pdf, activeId, page]);

  // the scrolling viewer tells us which page is at the top
  const onPageChange = useCallback((p: number) => { setPage(p); setPageDraft(String(p)); }, []);

  // The eraser is temporary: it switches itself off after a few idle seconds, so you are back to writing.
  useEffect(() => {
    if (!eraser) return;
    const t = window.setTimeout(() => setEraser(false), 8000);
    return () => window.clearTimeout(t);
  }, [eraser, eraseTick]);
  // External keyboard: E eraser, Esc leaves eraser / clip
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      if (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "e") setEraser(v => !v);
      else if (e.key === "Escape") { setWsFull(false); setEraser(false); setClipMode(false); setSearchOpen(false); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  function toggleFingerDraws() {
    setFingerDraws(v => { try { localStorage.setItem("studydesk.fingerDraws", v ? "0" : "1"); } catch { /* ignore */ } return !v; });
  }

  function chooseTool(t: "pen" | "hl") {
    if (tool === t) setPaletteOpen(o => !o);
    else { setTool(t); setPaletteOpen(false); try { localStorage.setItem("studydesk.tool", t); } catch { /* ignore */ } }
    setEraser(false); setClipMode(false);
  }
  function clampPal(x: number, y: number) {
    const el = palRef.current, par = el?.offsetParent as HTMLElement | null;
    if (!el || !par) return { x, y };
    return { x: Math.max(0, Math.min(par.clientWidth - el.offsetWidth, x)), y: Math.max(0, Math.min(par.clientHeight - el.offsetHeight, y)) };
  }
  function palDown(e: React.PointerEvent<HTMLElement>) {
    const el = palRef.current;
    if (!el) return;
    e.preventDefault();
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    const r = el.getBoundingClientRect();
    palDrag.current = { dx: e.clientX - r.left, dy: e.clientY - r.top };
  }
  function palMove(e: React.PointerEvent<HTMLElement>) {
    const d = palDrag.current, par = palRef.current?.offsetParent as HTMLElement | null;
    if (!d || !par) return;
    const pr = par.getBoundingClientRect();
    setPalPos(clampPal(e.clientX - pr.left - d.dx, e.clientY - pr.top - d.dy));
  }
  function palUp() {
    if (!palDrag.current) return;
    palDrag.current = null;
    setPalPos(pos => { try { if (pos) localStorage.setItem("studydesk.palettePos", JSON.stringify(pos)); } catch { /* ignore */ } return pos; });
  }
  function palReset() { setPalPos(null); try { localStorage.removeItem("studydesk.palettePos"); } catch { /* ignore */ } }

  function goToPage(next: number) {
    if (!totalPages) return;
    const clamped = Math.min(totalPages, Math.max(1, Math.round(next) || 1));
    setPage(clamped);
    setPageDraft(String(clamped));
    setNav({ page: clamped, n: ++navSeq.current });
  }

  // ---- annotations (saved to IndexedDB immediately) ----
  function addAnnotation(a: Annotation) {
    setAnnotations(prev => [...prev, a]);
    setUndoIds(u => [...u, a.id]);
    void db.annotations.put(a);
  }
  function removeAnnotations(ids: string[]) {
    const set = new Set(ids);
    setAnnotations(prev => prev.filter(a => !set.has(a.id)));
    setUndoIds(u => u.filter(id => !set.has(id)));
    if (openHl && set.has(openHl)) setOpenHl(null);
    void db.annotations.bulkDelete(ids);
  }
  function updateHighlight(id: string, patch: Partial<HighlightAnnotation>) {
    setAnnotations(prev => prev.map(a => (a.id === id && a.kind === "highlight" ? { ...a, ...patch } : a)));
    void db.annotations.update(id, patch);
  }
  function undo() {
    const id = undoIds[undoIds.length - 1];
    if (id) removeAnnotations([id]);
  }

  // Tapping a toolbar button can collapse the selection on iPad, so the last selection is
  // remembered for a moment after it disappears.
  const handleSelection = useCallback((sel: PageSelection | null) => {
    window.clearTimeout(selTimer.current);
    if (sel) { selRef.current = sel; setSelection(sel); return; }
    selTimer.current = window.setTimeout(() => { selRef.current = null; setSelection(null); }, 900);
  }, []);
  function clearSelection() {
    window.getSelection()?.removeAllRanges();
    window.clearTimeout(selTimer.current);
    selRef.current = null;
    setSelection(null);
  }

  function highlightSelection(color: string) {
    const sel = selRef.current;
    setHlColor(color);
    if (!sel || !activeId) return;
    addAnnotation({ id: newId(), docId: activeId, page: sel.page, kind: "highlight", color, rects: sel.rects, text: sel.text, note: "", createdAt: Date.now() });
    clearSelection();
  }
  function selectionToBoard() {
    const sel = selRef.current;
    if (!sel || !active) return;
    boards.addItem({ type: "excerpt", text: sel.text, color: hlColor, docId: active.id, docName: active.name, page: sel.page, w: 280, h: 150 });
    setWsOpen(true);
    setStatus("Added to workspace");
    clearSelection();
  }
  function highlightToBoard(h: HighlightAnnotation) {
    if (!active) return;
    const text = h.note ? `${h.text}\n\n— ${h.note}` : h.text;
    boards.addItem({ type: "excerpt", text, color: h.color, docId: active.id, docName: active.name, page: h.page, w: 280, h: 170 });
    setWsOpen(true);
    setStatus("Added to workspace");
  }
  async function clipToBoard(page: number, rect: NRect) {
    if (!pdf || !active) return;
    try {
      setStatus("Capturing…");
      const { blob, aspect, naturalWidth } = await clipRegion(pdf, page, rect);
      // card as wide as the clip is in the PDF at 100%, so the text keeps its real size
      const w = Math.min(640, Math.max(140, Math.round(naturalWidth)));
      boards.addItem({ type: "image", image: blob, aspect, docId: active.id, docName: active.name, page, w, h: w / aspect + 56 });
      setWsOpen(true);
      setClipMode(false);   // clipping is one-shot
      setStatus("Clip added to workspace");
    } catch (error) {
      console.error(error);
      setStatus("Could not capture that area");
    }
  }
  function selectionToImage() {
    const sel = selRef.current;
    if (!sel) return;
    const x = Math.min(...sel.rects.map(r => r.x)), y = Math.min(...sel.rects.map(r => r.y));
    const x2 = Math.max(...sel.rects.map(r => r.x + r.w)), y2 = Math.max(...sel.rects.map(r => r.y + r.h));
    const pad = 0.006;
    const rect = { x: Math.max(0, x - pad), y: Math.max(0, y - pad), w: Math.min(1, x2 + pad) - Math.max(0, x - pad), h: Math.min(1, y2 + pad) - Math.max(0, y - pad) };
    clearSelection();
    void clipToBoard(sel.page, rect);
  }
  async function jumpTo(docId: string, targetPage: number) {
    setWsFull(false);
    if (activeId === docId) { goToPage(targetPage); return; }
    const rec = await db.documents.get(docId);
    if (!rec) { setStatus("That PDF is no longer in your library"); return; }
    await openDocument(rec, targetPage);
  }

  async function exportBoard() {
    const out = await boards.exportJson();
    if (!out) return;
    saveBlob(new Blob([out.json], { type: "application/json" }), `${safeName(out.name, "workspace")}.studydesk.json`);
    setStatus("Workspace backup saved");
  }
  async function backupAll() {
    try {
      saveBlob(await exportAll(), `StudyDesk backup ${new Date().toISOString().slice(0, 10)}.json`);
      markBackedUp(); setBackedUpAt(Date.now());
      setStatus("Backup saved");
    } catch (error) { console.error(error); setStatus("Backup failed"); }
  }
  async function restoreAll(file: File) {
    try {
      const r = await importAll(await file.text());
      setStatus(`Restored ${r.boards} workspace(s), ${r.annotations} annotation(s)` + (r.skipped ? ` · ${r.skipped} skipped (import those PDFs first, then restore again)` : ""));
      window.setTimeout(() => window.location.reload(), 1800);
    } catch (error) { console.error(error); setStatus("That file is not a StudyDesk backup"); }
  }
  async function exportBoardPdf() {
    if (!boards.board) return;
    try {
      setStatus("Building PDF…");
      saveBlob(await boardPdf(boards.board), `${safeName(boards.board.name, "workspace")}.pdf`);
      setStatus("Workspace PDF saved");
    } catch (error) { console.error(error); setStatus("Could not export the workspace"); }
  }
  async function exportAnnotated() {
    if (!active) return;
    try {
      setStatus("Building annotated PDF…");
      const rec = await db.documents.get(active.id);
      if (!rec) throw new Error("missing");
      saveBlob(await annotatedPdf(rec.file, annotations), `${safeName(active.name.replace(/\.pdf$/i, ""), "document")} annotated.pdf`);
      setStatus("Annotated PDF saved");
    } catch (error) { console.error(error); setStatus("Could not export the PDF"); }
  }
  async function importBoard(file: File) {
    try { await boards.importJson(await file.text()); setStatus("Workspace imported"); }
    catch (error) { console.error(error); setStatus("That file is not a StudyDesk workspace"); }
  }
  async function newBoard(thenOpen = false) {
    const name = await askText("Name your new workspace", `Workspace ${boards.list.length + 1}`);
    if (name === null) return;
    await boards.create(name);
    if (thenOpen) setWsOnly(true);
  }
  async function renameBoardById(id: string, current: string) {
    const name = await askText("Workspace name", current);
    if (name) void boards.renameById(id, name);
  }
  async function renameBoard() {
    const name = await askText("Workspace name", boards.board?.name ?? "");
    if (name) void boards.rename(name);
  }
  async function deleteBoard() {
    if (await askConfirm(`Delete workspace "${boards.board?.name}"? This cannot be undone.`)) void boards.remove();
  }

  // draggable divider between reader and workspace
  function startSplit(e: React.PointerEvent<HTMLDivElement>) {
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
  }
  function moveSplit(e: React.PointerEvent<HTMLDivElement>) {
    if (!e.currentTarget.hasPointerCapture(e.pointerId) || !workspaceRef.current) return;
    const r = workspaceRef.current.getBoundingClientRect();
    const f = (e.clientX - r.left) / r.width;
    if (f > 0.88) { setWsOpen(false); setSplit(0.55); try { localStorage.setItem("studydesk.split", "0.55"); } catch { /* ignore */ } return; }
    if (f < 0.12) { setWsFull(true); return; }
    setSplit(Math.min(0.8, Math.max(0.25, f)));
  }
  function endSplit() { try { localStorage.setItem("studydesk.split", String(split)); } catch { /* ignore */ } }

  async function runSearch() {
    const doc = pdf;
    const query = search.trim().toLowerCase().replace(/\s+/g, " ");
    if (!doc || !query) return;
    const seq = ++searchSeq.current;
    setSearching(true);
    setHits([]);
    const found: SearchHit[] = [];
    try {
      for (let p = 1; p <= doc.numPages; p++) {
        const pdfPage = await doc.getPage(p);
        const content = await pdfPage.getTextContent();
        pdfPage.cleanup();
        if (seq !== searchSeq.current) return; // document changed or new search started
        const text = content.items
          .map(item => ("str" in item ? item.str : ""))
          .join(" ")
          .replace(/\s+/g, " ");
        const index = text.toLowerCase().indexOf(query);
        if (index >= 0) {
          found.push({
            page: p,
            text: text.slice(Math.max(0, index - 70), Math.min(text.length, index + query.length + 100))
          });
        }
      }
      setHits(found);
      setStatus(found.length ? `${found.length} matching page(s)` : "No matches found");
    } catch (error) {
      if (seq !== searchSeq.current) return;
      console.error(error);
      setStatus("Search failed");
    } finally {
      if (seq === searchSeq.current) setSearching(false);
    }
  }

  async function deleteDocument(id: string) {
    if (!(await askConfirm("Delete this PDF and its local copy from StudyDesk?"))) return;
    await db.documents.delete(id);
    await db.annotations.where("docId").equals(id).delete();
    if (activeId === id) closeDocument();
    await refreshLibrary();
  }

  async function backToLibrary() {
    closeDocument();
    await refreshLibrary(); // so "Last page" and ordering are current
  }

  return (
    <main className={"app-shell" + (active || wsOnly ? " reading" : "")}>
      <header className="topbar">
        <div className="brand"><span className="brand-mark">S</span><div><strong>StudyDesk</strong><small>PDF research workspace</small></div></div>
        <div className="top-actions">
          <span className="save-status" role="status"><i />{status}</span>
          <button className="primary" onClick={() => fileInputRef.current?.click()}>＋ Import PDF</button>
          <input
            ref={fileInputRef}
            hidden
            type="file"
            accept="application/pdf,.pdf"
            multiple
            onChange={e => {
              const files = Array.from(e.target.files ?? []);
              e.target.value = ""; // allow picking the same file again
              void importFiles(files);
            }}
          />
        </div>
      </header>

      {!active && wsOnly ? (
        <section className="workspace ws-full ws-only" style={{ "--cols": "minmax(0,1fr)" } as React.CSSProperties}>
          <aside className="notes-panel">
            {boards.board && <Workspace onBack={() => setWsOnly(false)}
              board={boards.board} list={boards.list} update={boards.update}
              onSwitch={id => void boards.switchTo(id)} onNew={() => void newBoard()}
              onRename={() => void renameBoard()} onDelete={() => void deleteBoard()}
              onExport={() => void exportBoard()} onExportPdf={() => void exportBoardPdf()} onImport={f => void importBoard(f)}
              onJump={(d, p) => void jumpTo(d, p)} />}
          </aside>
        </section>
      ) : !active ? (
        <section className="library-screen">
          <div className="welcome">
            <p className="eyebrow">YOUR PERSONAL STUDY SPACE</p>
            <h1>Read deeply.<br /><em>Think clearly.</em></h1>
            <p>Bring your PDFs into one calm workspace. Your documents are stored locally in this browser.</p>
            <button className="primary large" onClick={() => fileInputRef.current?.click()}>Import your first PDF</button>
          </div>
          {(documents.length > 0 || boards.list.some(w => w.count > 0)) && (
            <section className="backup-row">
              <div>
                <strong>{Date.now() - backedUpAt > 7 * 864e5 ? (backedUpAt ? "Time for a backup" : "You haven't backed up yet") : "Backup"}</strong>
                <small>{backedUpAt ? `Last backup: ${new Date(backedUpAt).toLocaleDateString()}` : "Your work lives only in this browser, so keep a copy."} Saves all workspaces and annotations (not the PDFs).</small>
              </div>
              <button className={Date.now() - backedUpAt > 7 * 864e5 ? "primary" : ""} onClick={() => void backupAll()}>Back up everything</button>
              <button onClick={() => restoreRef.current?.click()}>Restore…</button>
              <input ref={restoreRef} hidden type="file" accept=".json,application/json" onChange={e => { const f = e.target.files?.[0]; e.target.value = ""; if (f) void restoreAll(f); }} />
            </section>
          )}
          <section className="library">
            <div className="section-heading"><div><h2>Your workspaces</h2><p>Open one on its own, no PDF needed</p></div>
              <button onClick={() => void newBoard(true)}>＋ New workspace</button></div>
            <div className="doc-grid ws-grid">{boards.list.map(w => (
              <article className="doc-card" key={w.id}>
                <button className="doc-open" onClick={() => { void boards.switchTo(w.id).then(() => setWsOnly(true)); }}>
                  <span className="pdf-icon ws-icon">▦</span><strong>{w.name}</strong>
                  <small>{w.count} card{w.count === 1 ? "" : "s"} · {new Date(w.updatedAt).toLocaleDateString()}</small>
                </button>
                <button className="delete" style={{ right: 44 }} aria-label={`Rename ${w.name}`} onClick={() => void renameBoardById(w.id, w.name)}>✎</button>
              </article>))}</div>
          </section>
          <section className="library">
            <div className="section-heading"><div><h2>Your library</h2><p>{documents.length} document{documents.length === 1 ? "" : "s"} stored on this device</p></div></div>
            {documents.length === 0 ? <div className="empty">No PDFs yet. Import a document to begin.</div> :
              <div className="doc-grid">{documents.map(doc => <article className="doc-card" key={doc.id}>
                <button className="doc-open" onClick={() => void openDocument(doc)}><span className="pdf-icon">PDF</span><strong>{doc.name}</strong><small>Last page: {doc.lastPage}</small></button>
                <button className="delete" aria-label={`Delete ${doc.name}`} onClick={() => void deleteDocument(doc.id)}>×</button>
              </article>)}</div>}
          </section>
        </section>
      ) : (
        <section className={"workspace" + (wsFull ? " ws-full" : "")} ref={workspaceRef}
          style={{ "--cols": wsFull ? "minmax(0,1fr)" : wsOpen ? `minmax(0,${split}fr) 14px minmax(0,${1 - split}fr)` : "minmax(0,1fr)" } as React.CSSProperties}>
          <aside className="reader-panel">
            <div className="panel-toolbar">
              <button className="text-button" onClick={() => void backToLibrary()}>← Library</button>
              <span className="filename" title={active.name}>{active.name}</span>
              <span className="page-jump">
                <input
                  aria-label="Page number"
                  type="number"
                  inputMode="numeric"
                  min="1"
                  max={totalPages}
                  value={pageDraft}
                  onChange={e => setPageDraft(e.target.value)}
                  onBlur={() => goToPage(Number(pageDraft))}
                  onKeyDown={e => { if (e.key === "Enter") e.currentTarget.blur(); }}
                /> / {totalPages}
              </span>
              <button className={searchOpen ? "on" : ""} aria-label="Search in PDF" aria-pressed={searchOpen} onClick={() => setSearchOpen(o => !o)}>Find</button>
              <div className="reader-controls">
                <button aria-label="Zoom out" disabled={zoom <= MIN_ZOOM} onClick={() => setZoom(z => Math.max(MIN_ZOOM, +(z - .1).toFixed(2)))}>−</button>
                <span>{Math.round(zoom * 100)}%</span>
                <button aria-label="Zoom in" disabled={zoom >= MAX_ZOOM} onClick={() => setZoom(z => Math.min(MAX_ZOOM, +(z + .1).toFixed(2)))}>＋</button>
              </div>
              <button className={wsOpen ? "on" : ""} onClick={() => setWsOpen(o => !o)} aria-pressed={wsOpen}>Workspace</button>
              <div className="menu-wrap">
                <button aria-label="PDF menu" aria-expanded={readerMenu} onClick={() => setReaderMenu(m => !m)}>⋯</button>
                {readerMenu && <div className="menu" onClick={() => setReaderMenu(false)}>
                  <button onClick={() => void exportAnnotated()}>Export annotated PDF</button>
                </div>}
              </div>
            </div>
            {searchOpen && (
              <div className="search-pop">
                <div className="searchbar">
                  <input type="search" autoFocus value={search} onChange={e => setSearch(e.target.value)} onKeyDown={e => { if (e.key === "Enter") void runSearch(); }} placeholder="Search text in this PDF…" />
                  <button onClick={() => void runSearch()} disabled={searching || !search.trim()}>{searching ? "Searching…" : "Search"}</button>
                  <button aria-label="Close search" onClick={() => setSearchOpen(false)}>✕</button>
                </div>
                {hits.length > 0 && <div className="search-results">{hits.map(hit => <button key={hit.page} onClick={() => { goToPage(hit.page); setSearchOpen(false); }}><b>Page {hit.page}</b><span>{hit.text}</span></button>)}</div>}
              </div>
            )}
            {pdf && <PdfViewer
              pdf={pdf} zoom={zoom} minZoom={MIN_ZOOM} maxZoom={MAX_ZOOM} onZoom={setZoom}
              penColor={penColor} eraser={eraser} highlighter={tool === "hl"} hlColor={hlColor}
              onHighlightText={(pg, rects, text) => active && addAnnotation({ id: newId(), docId: active.id, page: pg, kind: "highlight", color: hlColor, rects, text, note: "", createdAt: Date.now() })} fingerDraws={fingerDraws} clipMode={clipMode}
              annotations={annotations} nav={nav} onPageChange={onPageChange}
              openId={openHl} onOpenHighlight={setOpenHl}
              onAddInk={(pg, points, width) => addAnnotation({ id: newId(), docId: active.id, page: pg, kind: "ink", color: penColor, width, points, createdAt: Date.now() })}
              onEraseInk={ids => { removeAnnotations(ids); setEraseTick(t => t + 1); }}
              onClip={(pg, rect) => void clipToBoard(pg, rect)}
              onClipDone={() => setClipMode(false)}
              onSelection={handleSelection}
              onUpdateHighlight={updateHighlight}
              onDeleteAnnotation={id => removeAnnotations([id])}
              onSendToBoard={highlightToBoard}
              onError={setStatus}
            />}
            {(eraser || clipMode) && (
              <div className="mode-chip" role="status">
                {clipMode ? "Drag over what you want to clip" : "Eraser on · rub over ink"}
                <button onClick={() => { setEraser(false); setClipMode(false); }}>Done</button>
              </div>
            )}
            <div className="palette" role="toolbar" aria-label="Pencil tools" ref={palRef}
              style={palPos ? { left: palPos.x, top: palPos.y, right: "auto", bottom: "auto" } : undefined}>
              {paletteOpen && (
                <div className="palette-pop">
                  <div className="swatches" role="group" aria-label={tool === "pen" ? "Pen colour" : "Highlighter colour"}>
                    {(tool === "pen" ? PEN_COLORS : HIGHLIGHT_COLORS).map(c => (
                      <button key={c} className={"swatch round" + (c === (tool === "pen" ? penColor : hlColor) ? " on" : "")} style={{ background: c }}
                        aria-label="Colour" onClick={() => { if (tool === "pen") setPenColor(c); else setHlColor(c); setEraser(false); setPaletteOpen(false); }} />
                    ))}
                  </div>
                  <label className="check"><input type="checkbox" checked={fingerDraws} onChange={toggleFingerDraws} /> Finger or mouse also draws</label>
                </div>
              )}
              <span className="grip" role="button" aria-label="Drag to move the toolbar (double-tap to reset)" title="Drag to move"
                onPointerDown={palDown} onPointerMove={palMove} onPointerUp={palUp} onPointerCancel={palUp} onDoubleClick={palReset}>⠿</span>
              <button className={"tool-btn" + (tool === "pen" && !eraser && !clipMode ? " active" : "")} aria-label="Pen" aria-pressed={tool === "pen"} onClick={() => chooseTool("pen")}>
                <span className="dot-i" style={{ background: penColor }} />✎
              </button>
              <button className={"tool-btn" + (tool === "hl" && !eraser && !clipMode ? " active" : "")} aria-label="Highlighter" aria-pressed={tool === "hl"} onClick={() => chooseTool("hl")}>
                <span className="dot-i" style={{ background: hlColor }} />▮
              </button>
              <button className={eraser ? "on" : ""} aria-pressed={eraser} aria-label="Eraser" onClick={() => { setEraser(v => !v); setClipMode(false); }}>⌫</button>
              <button aria-label="Undo" disabled={undoIds.length === 0} onClick={undo}>↶</button>
              <button className={clipMode ? "on" : ""} aria-pressed={clipMode} aria-label="Clip an area" onClick={() => { setClipMode(v => !v); setEraser(false); clearSelection(); }}>✂ Clip</button>
            </div>
          </aside>
          {wsOpen && <div className="splitter" role="separator" aria-orientation="vertical" aria-label="Resize workspace"
            onPointerDown={startSplit} onPointerMove={moveSplit} onPointerUp={endSplit} onPointerCancel={endSplit}
            onDoubleClick={() => { setSplit(0.55); try { localStorage.setItem("studydesk.split", "0.55"); } catch { /* ignore */ } }} />}
          {wsOpen && <aside className="notes-panel">
            {boards.board && <Workspace full={wsFull} onToggleFull={() => setWsFull(f => !f)}
              board={boards.board} list={boards.list} update={boards.update}
              onSwitch={id => void boards.switchTo(id)} onNew={() => void newBoard()}
              onRename={() => void renameBoard()} onDelete={() => void deleteBoard()}
              onExport={() => void exportBoard()} onExportPdf={() => void exportBoardPdf()} onImport={f => void importBoard(f)}
              onJump={(d, p) => void jumpTo(d, p)} />}
          </aside>}
          {wsFull && <button className="rd-tab" aria-label="Show PDF" title="Show PDF" onClick={() => setWsFull(false)}>›</button>}
          {!wsOpen && <button className="ws-tab" aria-label="Show workspace" title="Show workspace"
            onClick={() => { setSplit(0.55); setWsOpen(true); }}>‹</button>}
        </section>
      )}
      {selection && active && (
        <div className="sel-bar" role="toolbar" aria-label="Selected text"
          style={{
            left: Math.max(8, Math.min(window.innerWidth - 330, selection.anchor.x - 165)),
            top: Math.max(8, Math.min(window.innerHeight - 64, selection.anchor.y + 12))
          }}
          onPointerDown={e => e.preventDefault()}>
          {HIGHLIGHT_COLORS.map(c => (
            <button key={c} className="swatch" style={{ background: c }} aria-label="Highlight selection" onClick={() => highlightSelection(c)} />
          ))}
          <button onClick={selectionToBoard}>→ Workspace</button>
          <button onClick={selectionToImage}>Image</button>
          <button aria-label="Dismiss" onClick={clearSelection}>✕</button>
        </div>
      )}
      {dialog && (
        <div className="dialog-backdrop" onClick={() => closeDialog(dialog.input ? null : false)}>
          <form className="dialog" onClick={e => e.stopPropagation()}
            onSubmit={e => { e.preventDefault(); closeDialog(dialog.input ? dialog.value.trim() : true); }}>
            <p>{dialog.message}</p>
            {dialog.input && <input autoFocus aria-label={dialog.message} value={dialog.value}
              onChange={e => setDialog({ ...dialog, value: e.target.value })} />}
            <div className="dialog-actions">
              <button type="button" onClick={() => closeDialog(dialog.input ? null : false)}>Cancel</button>
              <button type="submit" className={dialog.input ? "primary" : "primary danger-fill"}>{dialog.ok}</button>
            </div>
          </form>
        </div>
      )}
      <footer className="footer"><span>StudyDesk · Local-first by design</span><span>Your PDFs stay in this browser on this device.</span></footer>
    </main>
  );
}

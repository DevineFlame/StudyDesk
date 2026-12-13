import { useCallback, useEffect, useRef, useState } from "react";
import { db, type Board, type BoardItem } from "../db";
import { newId } from "../lib/geometry";
import { findFreeSpot, revealView } from "../lib/board";

type DistOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type NewItem = DistOmit<BoardItem, "id" | "x" | "y" | "z">;

const ACTIVE_KEY = "studydesk.board";

function makeBoard(name: string): Board {
  const now = Date.now();
  return { id: newId(), name, items: [], view: { x: 0, y: 0, scale: 1 }, createdAt: now, updatedAt: now };
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result));
    r.onerror = () => rej(r.error);
    r.readAsDataURL(blob);
  });
}

/**
 * Workspaces ("boards"). The latest board lives in a ref so rapid drag events never see stale
 * state; changes are written to IndexedDB shortly after (and immediately when the app is hidden).
 */
export function useBoards() {
  const [board, setBoard] = useState<Board | null>(null);
  const [list, setList] = useState<{ id: string; name: string; count: number; updatedAt: number }[]>([]);
  const ref = useRef<Board | null>(null);
  const timer = useRef<number | undefined>(undefined);

  const refreshList = useCallback(async () => {
    const all = await db.boards.orderBy("updatedAt").reverse().toArray();
    setList(all.map(b => ({ id: b.id, name: b.name, count: b.items.length, updatedAt: b.updatedAt })));
  }, []);

  const flush = useCallback(async () => {
    window.clearTimeout(timer.current);
    if (ref.current) await db.boards.put(ref.current);
  }, []);

  const activate = useCallback((b: Board) => {
    ref.current = b;
    setBoard(b);
    try { localStorage.setItem(ACTIVE_KEY, b.id); } catch { /* storage unavailable */ }
  }, []);

  useEffect(() => {
    void (async () => {
      let all = await db.boards.toArray();
      if (all.length === 0) { const b = makeBoard("Workspace 1"); await db.boards.put(b); all = [b]; }
      let wanted: string | null = null;
      try { wanted = localStorage.getItem(ACTIVE_KEY); } catch { /* ignore */ }
      activate(all.find(b => b.id === wanted) ?? all.sort((a, b) => b.updatedAt - a.updatedAt)[0]);
      await refreshList();
    })();
    const onHide = () => { if (document.visibilityState === "hidden") void flush(); };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", onHide);
    return () => {
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", onHide);
      void flush();
    };
  }, [activate, flush, refreshList]);

  const update = useCallback((fn: (b: Board) => Board) => {
    const cur = ref.current;
    if (!cur) return;
    const next = { ...fn(cur), updatedAt: Date.now() };
    ref.current = next;
    setBoard(next);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => { if (ref.current) void db.boards.put(ref.current); }, 500);
  }, []);

  const addItem = useCallback((item: NewItem) => {
    update(b => {
      const z = b.items.reduce((m, i) => Math.max(m, i.z), 0) + 1;
      const { x, y } = findFreeSpot(b, item.w, item.h);
      return { ...b, items: [...b.items, { ...item, id: newId(), x, y, z } as BoardItem], view: revealView(b, x, y, item.w, item.h) };
    });
  }, [update]);

  const switchTo = useCallback(async (id: string) => {
    await flush();
    const b = await db.boards.get(id);
    if (b) activate(b);
  }, [activate, flush]);

  const create = useCallback(async (name?: string) => {
    await flush();
    const b = makeBoard(name?.trim() || `Workspace ${list.length + 1}`);
    await db.boards.put(b);
    activate(b);
    await refreshList();
  }, [activate, flush, list.length, refreshList]);

  const rename = useCallback(async (name: string) => {
    update(b => ({ ...b, name: name.trim() || b.name }));
    await flush();
    await refreshList();
  }, [flush, refreshList, update]);

  const renameById = useCallback(async (id: string, name: string) => {
    const nm = name.trim();
    if (!nm) return;
    if (ref.current?.id === id) { await rename(nm); return; }
    await db.boards.update(id, { name: nm });
    await refreshList();
  }, [refreshList, rename]);

  const remove = useCallback(async () => {
    const cur = ref.current;
    if (!cur) return;
    window.clearTimeout(timer.current);
    await db.boards.delete(cur.id);
    const rest = await db.boards.toArray();
    ref.current = null;
    if (rest.length === 0) { const b = makeBoard("Workspace 1"); await db.boards.put(b); activate(b); }
    else activate(rest.sort((a, b) => b.updatedAt - a.updatedAt)[0]);
    await refreshList();
  }, [activate, refreshList]);

  const exportJson = useCallback(async (): Promise<{ name: string; json: string } | null> => {
    const cur = ref.current;
    if (!cur) return null;
    const items = await Promise.all(cur.items.map(async i =>
      i.type === "image" ? { ...i, image: await blobToDataUrl(i.image) } : i));
    return {
      name: cur.name,
      json: JSON.stringify({ format: "studydesk-board", version: 1, board: { ...cur, items } })
    };
  }, []);

  const importJson = useCallback(async (text: string) => {
    const data = JSON.parse(text);
    if (data?.format !== "studydesk-board" || !data.board) throw new Error("Not a StudyDesk workspace file");
    const src = data.board as Board;
    const items: BoardItem[] = await Promise.all((src.items ?? []).map(async (i: BoardItem | (Omit<BoardItem, "image"> & { image: string })) =>
      i.type === "image" ? ({ ...i, image: await (await fetch(i.image as unknown as string)).blob() } as BoardItem) : (i as BoardItem)));
    await flush();
    const b: Board = { ...makeBoard(`${src.name || "Imported"} (imported)`), items, view: src.view ?? { x: 0, y: 0, scale: 1 } };
    await db.boards.put(b);
    activate(b);
    await refreshList();
  }, [activate, flush, refreshList]);

  return { board, list, update, addItem, switchTo, create, rename, renameById, remove, exportJson, importJson };
}

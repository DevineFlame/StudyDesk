import { db, type Board, type BoardItem, type Annotation } from "../db";

const LAST_KEY = "studydesk.lastBackup";
export const lastBackup = (): number => { try { return Number(localStorage.getItem(LAST_KEY)) || 0; } catch { return 0; } };
export const markBackedUp = () => { try { localStorage.setItem(LAST_KEY, String(Date.now())); } catch { /* ignore */ } };

const toData = (b: Blob) => new Promise<string>((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result)); r.onerror = () => rej(r.error); r.readAsDataURL(b); });

/** Everything except the PDF files themselves: all workspaces and every highlight / pen stroke. */
export async function exportAll(): Promise<Blob> {
  const [boards, annotations, docs] = await Promise.all([db.boards.toArray(), db.annotations.toArray(), db.documents.toArray()]);
  const outBoards = await Promise.all(boards.map(async b => ({
    ...b, items: await Promise.all(b.items.map(async i => i.type === "image" ? { ...i, image: await toData(i.image) } : i))
  })));
  const json = JSON.stringify({
    format: "studydesk-backup", version: 1, savedAt: Date.now(),
    documents: docs.map(d => ({ id: d.id, name: d.name })),
    boards: outBoards, annotations
  });
  return new Blob([json], { type: "application/json" });
}

/** Restores a backup. Annotations and card links are matched to your PDFs by file name, so import the PDFs first. */
export async function importAll(text: string): Promise<{ boards: number; annotations: number; skipped: number }> {
  const data = JSON.parse(text);
  if (data?.format !== "studydesk-backup") throw new Error("Not a StudyDesk backup");
  const current = await db.documents.toArray();
  const byName = new Map(current.map(d => [d.name, d.id]));
  const remap = new Map<string, string>();    // old doc id -> id of the PDF with the same name here
  for (const d of data.documents as { id: string; name: string }[]) {
    const id = byName.get(d.name);
    if (id) remap.set(d.id, id);
  }
  let skipped = 0;
  const anns: Annotation[] = [];
  for (const a of data.annotations as Annotation[]) {
    const id = remap.get(a.docId);
    if (id) anns.push({ ...a, docId: id }); else skipped++;
  }
  await db.annotations.bulkPut(anns);
  const boards: Board[] = await Promise.all((data.boards as Board[]).map(async b => ({
    ...b,
    items: await Promise.all(b.items.map(async (i: BoardItem) => {
      const item = ("docId" in i && remap.has(i.docId)) ? { ...i, docId: remap.get(i.docId)! } : i;
      return item.type === "image" && typeof (item as unknown as { image: unknown }).image === "string"
        ? ({ ...item, image: await (await fetch((item as unknown as { image: string }).image)).blob() } as BoardItem) : item;
    }))
  })));
  await db.boards.bulkPut(boards);
  return { boards: boards.length, annotations: anns.length, skipped };
}

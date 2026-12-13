import Dexie, { type Table } from "dexie";

export interface DocumentRecord {
  id: string;
  name: string;
  file: Blob;
  addedAt: number;
  lastOpenedAt: number;
  lastPage: number;
}

/** A rectangle in page-relative units (0..1 of page width/height) so it survives zoom. */
export interface NRect { x: number; y: number; w: number; h: number }

interface AnnotationBase { id: string; docId: string; page: number; color: string; createdAt: number }
export interface HighlightAnnotation extends AnnotationBase { kind: "highlight"; rects: NRect[]; text: string; note: string }
export interface InkAnnotation extends AnnotationBase { kind: "ink"; width: number; points: [number, number][] }
export type Annotation = HighlightAnnotation | InkAnnotation;

interface ItemBase { id: string; x: number; y: number; w: number; h: number; z: number }
export interface TextItem extends ItemBase { type: "text"; text: string }
export interface ExcerptItem extends ItemBase { type: "excerpt"; text: string; color: string; docId: string; docName: string; page: number }
export interface ImageItem extends ItemBase { type: "image"; image: Blob; aspect: number; docId: string; docName: string; page: number }
export interface InkStroke { color: string; width: number; pts: [number, number][] }
/** Handwriting kept as vector strokes (card-pixel coordinates), not converted to typed text. */
export interface InkItem extends ItemBase { type: "ink"; strokes: InkStroke[] }
export type BoardItem = TextItem | ExcerptItem | ImageItem | InkItem;

/** A saved workspace: free-form cards on a pannable canvas. */
export interface Board {
  id: string;
  name: string;
  items: BoardItem[];
  view: { x: number; y: number; scale: number };
  createdAt: number;
  updatedAt: number;
}

class StudyDeskDB extends Dexie {
  documents!: Table<DocumentRecord, string>;
  annotations!: Table<Annotation, string>;
  boards!: Table<Board, string>;

  constructor() {
    super("StudyDeskDB");
    this.version(1).stores({
      documents: "id, name, addedAt, lastOpenedAt"
    });
    // v2 keeps the documents table untouched and adds annotations + workspaces.
    this.version(2).stores({
      documents: "id, name, addedAt, lastOpenedAt",
      annotations: "id, docId, [docId+page]",
      boards: "id, updatedAt"
    });
  }
}

export const db = new StudyDeskDB();

/**
 * Ask the browser not to evict our data under storage pressure.
 * Safari/iPadOS is the most aggressive evictor, so this matters for an iPad app.
 * Returns true if storage is (now) persistent. Never throws.
 */
export async function requestPersistentStorage(): Promise<boolean> {
  try {
    if (!navigator.storage?.persist) return false;
    if (await navigator.storage.persisted()) return true;
    return await navigator.storage.persist();
  } catch {
    return false;
  }
}

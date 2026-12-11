/**
 * Auto Save (crash recovery).
 *
 * A few seconds after the user pauses (and every AUTOSAVE_INTERVAL_MS as a
 * backstop), each document with unsaved changes is written to a recovery
 * folder (main process <userData>/recovery; Library/Recovery on iPad): the
 * original PDF once, then only the annotations as JSON. The user's own file is
 * never touched. Snapshots disappear when a document is saved or closed, so
 * anything found at startup came from a crash / forced quit.
 */
import { useDocumentStore } from '../store/documentStore';
import { useAnnotationStore } from '../store/annotationStore';
import { useAssetStore, type ImageAsset } from '../store/assetStore';
import { useUIStore } from '../store/uiStore';
import type { Annotation, Bookmark, DocumentState } from '../types/annotations';

export const AUTOSAVE_INTERVAL_MS = 30_000;
export const RECOVERY_FORMAT = 1;

export interface RecoverySnapshotMeta {
  format: number;
  title: string;
  filePath: string | null;
  savedAt: number;
  pageCount: number;
  pageRotations: Record<number, number>;
  bookmarks?: Bookmark[];
  annotations: Annotation[];
  assets: { id: string; mimeType: ImageAsset['mimeType']; width: number; height: number }[];
  /** Moved to another window: the document had no unsaved changes. */
  wasSaved?: boolean;
  /** Moved to another window: values typed into form fields. */
  formValues?: [string, string | boolean][];
}

interface Tracked {
  stateId: string;
  source: Uint8Array;
  assetIds: Set<string>;
}

const tracked = new Map<string, Tracked>();
let timer: ReturnType<typeof setInterval> | null = null;
let running: Promise<void> | null = null;

function isDirty(doc: DocumentState): boolean {
  return doc.currentStateId !== doc.savedStateId;
}

function api() {
  const electronAPI = (typeof window !== 'undefined' ? window.electronAPI : undefined) as
    | Window['electronAPI']
    | undefined;
  return electronAPI && typeof electronAPI.recoveryWrite === 'function' ? electronAPI : null;
}

export function collectAnnotations(docId: string): Annotation[] {
  const state = useAnnotationStore.getState().docAnnotations.get(docId);
  if (!state) return [];
  const pages = [...state.pages.values()].sort((a, b) => a.pageIndex - b.pageIndex);
  return pages.flatMap((page) => page.annotations);
}

export function buildSnapshotMeta(doc: DocumentState, now = Date.now()): RecoverySnapshotMeta {
  const annotations = collectAnnotations(doc.id);
  const assets = useAssetStore.getState().getAssetsForDocument({ docId: doc.id, instanceId: doc.instanceId });
  const usedIds = new Set(
    annotations.flatMap((annotation) => (annotation.type === 'image' ? [annotation.assetId] : [])),
  );
  return {
    format: RECOVERY_FORMAT,
    title: doc.title,
    filePath: doc.filePath,
    savedAt: now,
    pageCount: doc.pageCount,
    pageRotations: doc.pageRotations,
    bookmarks: doc.bookmarks ?? [],
    annotations,
    assets: [...usedIds].flatMap((id) => {
      const asset = assets?.get(id);
      return asset ? [{ id, mimeType: asset.mimeType, width: asset.width, height: asset.height }] : [];
    }),
  };
}

/** JSON of each page's annotation list, reused while the page is unchanged (lists are immutable). */
const pageJson = new WeakMap<readonly Annotation[], string>();

/**
 * Same text as JSON.stringify(meta), but only pages that changed since the
 * last snapshot are serialized again: a long notebook costs little per save.
 */
export function serializeSnapshotMeta(docId: string, meta: RecoverySnapshotMeta): string {
  const state = useAnnotationStore.getState().docAnnotations.get(docId);
  const pages = state ? [...state.pages.values()].sort((a, b) => a.pageIndex - b.pageIndex) : [];
  const parts: string[] = [];
  for (const page of pages) {
    if (page.annotations.length === 0) continue;
    let json = pageJson.get(page.annotations);
    if (json === undefined) {
      json = JSON.stringify(page.annotations).slice(1, -1);
      pageJson.set(page.annotations, json);
    }
    parts.push(json);
  }
  const { annotations: _annotations, ...rest } = meta;
  void _annotations;
  return `${JSON.stringify(rest).slice(0, -1)},"annotations":[${parts.join(',')}]}`;
}

async function snapshotDocument(doc: DocumentState): Promise<void> {
  const electronAPI = api();
  if (!electronAPI) return;
  const previous = tracked.get(doc.id);
  if (previous && previous.stateId === doc.currentStateId) return;

  const meta = buildSnapshotMeta(doc);
  const sendSource = !previous || previous.source !== doc.sourceData;
  const knownAssets = previous?.assetIds ?? new Set<string>();
  const assetStore = useAssetStore.getState().getAssetsForDocument({ docId: doc.id, instanceId: doc.instanceId });
  const newAssets = meta.assets
    .filter((asset) => !knownAssets.has(asset.id))
    .flatMap((asset) => {
      const full = assetStore?.get(asset.id);
      return full ? [{ ...asset, data: full.data }] : [];
    });

  await electronAPI.recoveryWrite(doc.id, serializeSnapshotMeta(doc.id, meta), sendSource ? doc.sourceData : null, newAssets);
  tracked.set(doc.id, {
    stateId: doc.currentStateId,
    source: doc.sourceData,
    assetIds: new Set([...knownAssets, ...newAssets.map((asset) => asset.id)]),
  });
}

/**
 * Write a complete snapshot of `doc` for another window to open (Move Tab to
 * New Window). It is not tracked here, so closing the tab keeps it; the new
 * window removes it once the document is restored.
 */
export async function writeTransferSnapshot(doc: DocumentState, formValues: ReadonlyMap<string, string | boolean>): Promise<void> {
  const electronAPI = api();
  if (!electronAPI) throw new Error('Moving tabs needs the MaliPDF desktop app.');
  const meta: RecoverySnapshotMeta = {
    ...buildSnapshotMeta(doc),
    wasSaved: !isDirty(doc),
    formValues: [...formValues],
  };
  const assetStore = useAssetStore.getState().getAssetsForDocument({ docId: doc.id, instanceId: doc.instanceId });
  const assets = meta.assets.flatMap((asset) => {
    const full = assetStore?.get(asset.id);
    return full ? [{ ...asset, data: full.data }] : [];
  });
  tracked.delete(doc.id);
  await electronAPI.recoveryWrite(doc.id, JSON.stringify(meta), doc.sourceData, assets);
}

/** Forget a document without deleting its snapshot (it moved to another window). */
export function untrackRecoverySnapshot(docId: string): void {
  tracked.delete(docId);
}

/** Delete a document's snapshot (after save, close or discard). */
export async function removeRecoverySnapshot(docId: string): Promise<void> {
  const electronAPI = api();
  tracked.delete(docId);
  if (!electronAPI) return;
  try {
    await electronAPI.recoveryRemove(docId);
  } catch (error) {
    console.warn('Could not remove recovery snapshot:', error);
  }
}

/** Snapshot every dirty document now; clean up saved/closed ones. */
export function runAutoSave(): Promise<void> {
  if (running) return running;
  // Never freeze the main thread with JSON/base64 recovery snapshots mid-stroke.
  if (useUIStore.getState().isDrawing) return Promise.resolve();
  running = (async () => {
    const documents = useDocumentStore.getState().documents;
    for (const docId of [...tracked.keys()]) {
      const doc = documents.get(docId);
      if (!doc || !isDirty(doc)) await removeRecoverySnapshot(docId);
    }
    for (const doc of documents.values()) {
      if (!isDirty(doc)) continue;
      try {
        await snapshotDocument(doc);
      } catch (error) {
        console.warn(`Auto save failed for "${doc.title}":`, error);
      }
    }
  })().finally(() => {
    running = null;
  });
  return running;
}

/** A snapshot is written this long after the last edit (a pause in writing). */
export const AUTOSAVE_IDLE_MS = 2_500;

let idleTimer: ReturnType<typeof setTimeout> | null = null;
let stopWatchingEdits: (() => void) | null = null;

/**
 * Snapshot shortly after the user pauses, like a notes app: the strokes are
 * safe within seconds, and the work (a small JSON write) never runs mid-stroke.
 */
export function scheduleIdleSnapshot(delayMs = AUTOSAVE_IDLE_MS): void {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (useUIStore.getState().isDrawing) {
      scheduleIdleSnapshot(delayMs);
      return;
    }
    void runAutoSave();
  }, delayMs);
}

export function startAutoSave(intervalMs = AUTOSAVE_INTERVAL_MS, idleMs = AUTOSAVE_IDLE_MS): () => void {
  stopAutoSave();
  timer = setInterval(() => void runAutoSave(), intervalMs);
  stopWatchingEdits = useDocumentStore.subscribe((state, prev) => {
    for (const doc of state.documents.values()) {
      if (prev.documents.get(doc.id)?.currentStateId !== doc.currentStateId && isDirty(doc)) {
        scheduleIdleSnapshot(idleMs);
        return;
      }
    }
  });
  return stopAutoSave;
}

export function stopAutoSave(): void {
  if (timer) clearInterval(timer);
  timer = null;
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = null;
  stopWatchingEdits?.();
  stopWatchingEdits = null;
}

/** Test helper. */
export function resetAutoSaveState(): void {
  stopAutoSave();
  tracked.clear();
  running = null;
}

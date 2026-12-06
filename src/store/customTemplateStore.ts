/**
 * Custom PDF Page Templates ("My PDF Templates" / "Özel PDF Şablonlarım").
 *
 * Lets educators and students import any PDF page once (e.g. a branded
 * Mali Academy grid solution sheet) and insert exact vector copies of that
 * page in one tap inside any open PDF or create multi-page notebooks from it.
 *
 * Storage:
 * - Metadata (`id`, `name`, `thumbnail`, dimensions) in Zustand `persist` (`localStorage`).
 * - Single-page vector PDF bytes in Capacitor `LIBRARY/CustomTemplates/<id>.pdf`
 *   on iPad/iPhone, and in IndexedDB (`malipdf_custom_templates_v1`) on
 *   Mac/Windows/Web (with an in-memory fallback for non-DOM tests).
 */
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { PDFDocument } from 'pdf-lib';
import { nanoid } from '../utils/nanoid';
import { base64ToBytes, bytesToBase64, callNative, isIpadApp } from '../platform/native';
import { displayDocName, renderPdfCoverThumbnail } from '../platform/ipadLibrary';

const LIBRARY_DIR = 'LIBRARY';
const NATIVE_PREFIX = 'CustomTemplates/';
const IDB_NAME = 'malipdf_custom_templates_v1';
const IDB_STORE = 'pdfs';

export interface CustomPageTemplate {
  id: string;
  name: string;
  thumbnail?: string;
  widthPt: number;
  heightPt: number;
  createdAt: number;
}

const memoryFallback = new Map<string, Uint8Array>();
let dbPromise: Promise<IDBDatabase> | null = null;

function openIdb(): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(new Error('IndexedDB unavailable'));
  }
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error('Failed to open custom templates database'));
    });
  }
  return dbPromise;
}

async function writeTemplateBytes(id: string, bytes: Uint8Array): Promise<void> {
  const copy = bytes.slice(0);
  memoryFallback.set(id, copy);
  if (isIpadApp()) {
    try {
      await callNative('Filesystem', 'writeFile', {
        path: `${NATIVE_PREFIX}${id}.pdf`,
        directory: LIBRARY_DIR,
        recursive: true,
        data: bytesToBase64(copy),
      });
      return;
    } catch (err) {
      console.warn('Could not persist custom template to iOS Filesystem, falling back to IndexedDB:', err);
    }
  }
  try {
    const db = await openIdb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(copy, id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Kept in memoryFallback for the current session (e.g. unit tests / private mode)
  }
}

async function readTemplateBytesRaw(id: string): Promise<Uint8Array | null> {
  const mem = memoryFallback.get(id);
  if (mem) return mem.slice(0);
  if (isIpadApp()) {
    try {
      const res = await callNative<{ data: string }>('Filesystem', 'readFile', {
        path: `${NATIVE_PREFIX}${id}.pdf`,
        directory: LIBRARY_DIR,
      });
      if (res?.data) {
        const bytes = base64ToBytes(res.data);
        memoryFallback.set(id, bytes);
        return bytes.slice(0);
      }
    } catch {
      // Fall through to IndexedDB
    }
  }
  try {
    const db = await openIdb();
    const loaded = await new Promise<Uint8Array | null>((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(id);
      req.onsuccess = () => {
        const val = req.result;
        if (!val) resolve(null);
        else if (val instanceof Uint8Array) resolve(val);
        else if (val instanceof ArrayBuffer) resolve(new Uint8Array(val));
        else resolve(null);
      };
      req.onerror = () => reject(req.error);
    });
    if (loaded) {
      memoryFallback.set(id, loaded);
      return loaded.slice(0);
    }
  } catch {
    // ignore
  }
  return null;
}

async function deleteTemplateBytes(id: string): Promise<void> {
  memoryFallback.delete(id);
  if (isIpadApp()) {
    try {
      await callNative('Filesystem', 'deleteFile', {
        path: `${NATIVE_PREFIX}${id}.pdf`,
        directory: LIBRARY_DIR,
      });
    } catch {
      // ignore
    }
  }
  try {
    const db = await openIdb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // ignore
  }
}

interface CustomTemplateStoreState {
  templates: CustomPageTemplate[];
  /** Pinned template used for one-tap "+ Add Page" during lectures / note taking. */
  defaultTemplateId: string | null;

  addTemplateFromPdfBytes: (
    rawBytes: Uint8Array,
    rawName: string,
    options?: { pageIndex?: number; makeDefault?: boolean },
  ) => Promise<CustomPageTemplate>;
  readTemplateBytes: (id: string) => Promise<Uint8Array | null>;
  renameTemplate: (id: string, name: string) => void;
  setDefaultTemplateId: (id: string | null) => void;
  removeTemplate: (id: string) => Promise<void>;
  getDefaultTemplate: () => CustomPageTemplate | null;
}

export const useCustomTemplateStore = create<CustomTemplateStoreState>()(
  persist(
    (set, get) => ({
      templates: [],
      defaultTemplateId: null,

      addTemplateFromPdfBytes: async (rawBytes, rawName, options) => {
        const srcDoc = await PDFDocument.load(rawBytes, { ignoreEncryption: true });
        const pageCount = srcDoc.getPageCount();
        if (pageCount < 1) {
          throw new Error('This PDF has no pages.');
        }
        const pageIndex = Math.max(0, Math.min(pageCount - 1, options?.pageIndex ?? 0));

        // Extract a standalone 1-page vector PDF preserving exact dimensions, fonts & artwork.
        const singleDoc = await PDFDocument.create();
        const [copiedPage] = await singleDoc.copyPages(srcDoc, [pageIndex]);
        singleDoc.addPage(copiedPage);
        const { width: widthPt, height: heightPt } = copiedPage.getSize();
        const singleBytes = await singleDoc.save();

        const id = `tpl_${nanoid(10)}`;
        await writeTemplateBytes(id, singleBytes);

        const rendered = await renderPdfCoverThumbnail(singleBytes).catch(() => null);
        const cleanName = displayDocName(rawName).trim() || 'Custom Template';
        const entry: CustomPageTemplate = {
          id,
          name: cleanName,
          thumbnail: rendered?.dataUrl,
          widthPt,
          heightPt,
          createdAt: Date.now(),
        };

        set((state) => ({
          templates: [entry, ...state.templates],
          defaultTemplateId: options?.makeDefault || !state.defaultTemplateId ? entry.id : state.defaultTemplateId,
        }));
        return entry;
      },

      readTemplateBytes: (id) => readTemplateBytesRaw(id),

      renameTemplate: (id, name) => {
        const trimmed = name.trim();
        if (!trimmed) return;
        set((state) => ({
          templates: state.templates.map((t) => (t.id === id ? { ...t, name: trimmed } : t)),
        }));
      },

      setDefaultTemplateId: (defaultTemplateId) => set({ defaultTemplateId }),

      removeTemplate: async (id) => {
        await deleteTemplateBytes(id);
        set((state) => {
          const next = state.templates.filter((t) => t.id !== id);
          const nextDefault = state.defaultTemplateId === id ? (next[0]?.id ?? null) : state.defaultTemplateId;
          return { templates: next, defaultTemplateId: nextDefault };
        });
      },

      getDefaultTemplate: () => {
        const { templates, defaultTemplateId } = get();
        if (templates.length === 0) return null;
        return templates.find((t) => t.id === defaultTemplateId) ?? templates[0];
      },
    }),
    {
      name: 'malipdf-custom-templates-v1',
      partialize: (state) => ({
        templates: state.templates,
        defaultTemplateId: state.defaultTemplateId,
      }),
    },
  ),
);

/**
 * Generates a brand-new multi-page PDF notebook composed of `pageCount` exact
 * vector copies of the selected custom PDF template (optionally preceded by a
 * cover PDF byte buffer if a cover was chosen in NewDocumentDialog).
 */
export async function generateNotebookFromCustomTemplate(
  templateId: string,
  pageCount: number,
  coverPdfBytes?: Uint8Array | null,
): Promise<Uint8Array> {
  const tplBytes = await useCustomTemplateStore.getState().readTemplateBytes(templateId);
  if (!tplBytes) {
    throw new Error('Custom PDF template data could not be loaded. Please re-import it.');
  }
  const tplDoc = await PDFDocument.load(tplBytes, { ignoreEncryption: true });
  const outDoc = await PDFDocument.create();

  if (coverPdfBytes) {
    const coverDoc = await PDFDocument.load(coverPdfBytes, { ignoreEncryption: true });
    if (coverDoc.getPageCount() > 0) {
      const [coverPage] = await outDoc.copyPages(coverDoc, [0]);
      outDoc.addPage(coverPage);
    }
  }

  const count = Math.max(1, Math.min(500, Math.floor(pageCount)));
  const indices = Array.from({ length: count }, () => 0);
  const copiedPages = await outDoc.copyPages(tplDoc, indices);
  for (const p of copiedPages) {
    outDoc.addPage(p);
  }
  return outDoc.save();
}

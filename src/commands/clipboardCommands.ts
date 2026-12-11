/**
 * Annotation clipboard: Copy / Cut / Paste / Duplicate.
 *
 * Annotations (and the image assets they reference) are kept in an in-app
 * clipboard. The system clipboard receives a picture of them (Copy / Cut
 * buttons) or a marker string (⌘C), so:
 *  - pasting inside MaliPDF restores the exact annotations, even across
 *    documents (image assets are carried along);
 *  - copying something else anywhere (text, an image) replaces the marker, and
 *    the next ⌘V pastes that instead.
 *
 * Paste goes to the active page of the active document; pasting back onto the
 * page it was copied from offsets each paste so copies do not stack exactly.
 */
import type { Annotation, ImageAnnotation, PdfPoint, PdfRect } from '../types/annotations';
import type { DocumentIdentity } from '../types/documentSession';
import type { ImageAsset } from '../store/assetStore';
import { useAnnotationStore } from '../store/annotationStore';
import { useAssetStore } from '../store/assetStore';
import { useDocumentStore } from '../store/documentStore';
import { useHistoryStore, makeAddAction, makeBatchAction, makeRemoveAction, type HistoryActionDraft } from '../store/historyStore';
import { useSelectionStore } from '../store/selectionStore';
import { documentSessionStore } from '../store/documentSessionStore';
import { translateAnnotation } from '../pdf/annotationTransform';
import { getGroupBounds } from '../pdf/annotationGeometry';
import { calculateDefaultImageBounds, normalizeAndCreateImageAsset } from '../pdf/imageUtils';
import { notifyUser } from '../utils/notify';
import { nanoid } from '../utils/nanoid';
import { imageSize, readSystemClipboard, type SystemClip } from '../platform/systemClipboard';
import { autoSizeTextBox, canvasMeasure } from '../pdf/textLayout';
import { useUIStore } from '../store/uiStore';
import type { TextAnnotation } from '../types/annotations';

/** Offset (PDF points) applied per repeated paste / duplicate on the same page. */
export const PASTE_OFFSET = 12;
const MARKER_PREFIX = 'MaliPDF-annotations:';

interface ClipboardContents {
  token: string;
  annotations: Annotation[];
  assets: Map<string, ImageAsset>;
  source: { docId: string; pageIndex: number };
  pasteCount: number;
}

interface ImageClipboardContents {
  data: ArrayBuffer;
  mimeType: string;
  /** Original captured PDF size (points) so pasted snapshots keep their exact readable scale. */
  preferredSizePt?: { width: number; height: number };
}

let clipboard: ClipboardContents | null = null;
let imageClipboard: ImageClipboardContents | null = null;
/**
 * Pixel size of the picture MaliPDF itself last put on the system clipboard
 * along with the in-app copy. When the system clipboard still holds a picture
 * of that size, the in-app copy is the newest one (exact vector annotations or
 * a snapshot at its readable size); anything else was copied later elsewhere
 * (another app, the Mac through Universal Clipboard) and is pasted instead.
 */
let systemCopySize: { width: number; height: number } | null = null;

export function rememberSystemCopy(size: { width: number; height: number } | null): void {
  systemCopySize = size;
}

export interface SelectionContext {
  identity: DocumentIdentity;
  pageIndex: number;
  annotations: Annotation[];
}

/** The selected annotations of the active document, in z-order. */
export function getActiveSelection(): SelectionContext | null {
  const identity = documentSessionStore.getState().activeIdentity;
  if (!identity) return null;
  const selection = useSelectionStore.getState().getSelection(identity);
  if (!selection || selection.pageIndex === null || selection.selectedIds.length === 0) return null;
  const selected = new Set(selection.selectedIds);
  const annotations = useAnnotationStore.getState()
    .getPageAnnotations(identity.docId, selection.pageIndex)
    .filter((a) => selected.has(a.id));
  if (annotations.length === 0) return null;
  return { identity, pageIndex: selection.pageIndex, annotations };
}

export function hasClipboardAnnotations(): boolean {
  return clipboard !== null;
}

export function hasClipboardImage(): boolean {
  return imageClipboard !== null;
}

export function hasClipboardContent(): boolean {
  return clipboard !== null || imageClipboard !== null;
}

export function getClipboardImage(): ImageClipboardContents | null {
  return imageClipboard;
}

/** Store a captured/copied image (e.g. Area Screenshot) in the in-app clipboard. */
export function copyImageToClipboard(
  data: ArrayBuffer,
  mimeType = 'image/png',
  preferredSizePt?: { width: number; height: number },
): void {
  imageClipboard = { data: data.slice(0), mimeType, preferredSizePt };
  clipboard = null;
  systemCopySize = null;
}

/** Marker string written to the system clipboard for the current copy. */
export function clipboardMarker(): string | null {
  return clipboard ? `${MARKER_PREFIX}${clipboard.token}` : null;
}

export function isOwnClipboardMarker(text: string | null | undefined): boolean {
  return !!text && !!clipboard && text === `${MARKER_PREFIX}${clipboard.token}`;
}

/** Copy the selection into the in-app clipboard. Returns the marker, or null. */
export function copySelection(): string | null {
  const context = getActiveSelection();
  if (!context) return null;
  const assetStore = useAssetStore.getState();
  const assets = new Map<string, ImageAsset>();
  for (const ann of context.annotations) {
    if (ann.type === 'image') {
      const asset = assetStore.getAsset(context.identity, ann.assetId);
      if (asset) assets.set(asset.id, asset);
    }
  }
  imageClipboard = null;
  systemCopySize = null;
  clipboard = {
    token: nanoid(),
    annotations: context.annotations.map((a) => structuredClone(a)),
    assets,
    source: { docId: context.identity.docId, pageIndex: context.pageIndex },
    pasteCount: 0,
  };
  return clipboardMarker();
}

/** Copy, then delete the selection as one undo step. */
export function cutSelection(): string | null {
  const context = getActiveSelection();
  const marker = copySelection();
  if (!context || !marker) return null;
  // A cut then paste on the same page should land exactly where it was.
  if (clipboard) clipboard.pasteCount = -1;
  removeAnnotations(context);
  return marker;
}

function removeAnnotations(context: SelectionContext): void {
  const { identity, pageIndex } = context;
  const annotationStore = useAnnotationStore.getState();
  const current = annotationStore.getPageAnnotations(identity.docId, pageIndex);
  const doomed = new Set(context.annotations.map((a) => a.id));
  const remaining: Annotation[] = [];
  const actions: HistoryActionDraft[] = [];
  for (const ann of current) {
    if (doomed.has(ann.id)) actions.push(makeRemoveAction(identity.docId, ann, remaining.length));
    else remaining.push(ann);
  }
  if (actions.length === 0) return;
  annotationStore.setPageAnnotations(identity.docId, pageIndex, remaining);
  useHistoryStore.getState().push(actions.length === 1 ? actions[0] : makeBatchAction(identity.docId, actions));
  useSelectionStore.getState().clearSelection(identity);
}

/**
 * Insert copies of `annotations` on `pageIndex` of the active document, as one
 * undo step, and select them. Returns the new annotations.
 */
function insertCopies(
  annotations: readonly Annotation[],
  assets: ReadonlyMap<string, ImageAsset>,
  pageIndex: number,
  offset: number,
): Annotation[] {
  const docStore = useDocumentStore.getState();
  const docId = docStore.activeDocId;
  const doc = docId ? docStore.documents.get(docId) : undefined;
  if (!doc || pageIndex < 0 || pageIndex >= doc.pageCount) return [];
  const identity: DocumentIdentity = { docId: doc.id, instanceId: doc.instanceId };

  const assetStore = useAssetStore.getState();
  for (const [assetId, asset] of assets) {
    if (!assetStore.getAsset(identity, assetId)) assetStore.addAsset(identity, asset);
  }

  const now = Date.now();
  const annotationStore = useAnnotationStore.getState();
  const startIndex = annotationStore.getPageAnnotations(doc.id, pageIndex).length;
  const copies = annotations.map((source) => {
    // PDF user space: +x is right, +y is up → offset right and down.
    const moved = translateAnnotation(structuredClone(source), offset, -offset);
    return { ...moved, id: nanoid(), pageIndex, createdAt: now, updatedAt: now } as Annotation;
  });

  const actions: HistoryActionDraft[] = copies.map((ann, i) => ({
    type: 'ADD_ANNOTATION',
    docId: doc.id,
    pageIndex,
    annotationId: ann.id,
    index: startIndex + i,
    before: null,
    after: ann,
  }));
  for (const ann of copies) annotationStore.addAnnotation(doc.id, ann);
  useHistoryStore.getState().push(actions.length === 1 ? actions[0] : makeBatchAction(doc.id, actions));
  useSelectionStore.getState().setSelection(identity, pageIndex, copies.map((a) => a.id));
  return copies;
}

/** Paste the in-app clipboard onto the active page. Returns the pasted annotations. */
export function pasteAnnotations(): Annotation[] {
  if (!clipboard) return [];
  const docStore = useDocumentStore.getState();
  const doc = docStore.activeDocId ? docStore.documents.get(docStore.activeDocId) : undefined;
  if (!doc) return [];

  const targetPage = doc.activePageIndex;
  const samePlace = clipboard.source.docId === doc.id && clipboard.source.pageIndex === targetPage;
  const offset = samePlace ? (clipboard.pasteCount + 1) * PASTE_OFFSET : 0;
  const pasted = insertCopies(clipboard.annotations, clipboard.assets, targetPage, offset);
  if (pasted.length > 0 && samePlace) clipboard.pasteCount += 1;
  return pasted;
}

/**
 * Paste copied/cut annotations centered at `targetCenter` (PDF coordinates) on `pageIndex`.
 * Used by tablet tap-to-paste so pasted strokes/shapes/images land right where you tapped.
 */
export function pasteAnnotationsAt(
  pageIndex: number,
  targetCenter: PdfPoint,
  cropBox?: PdfRect,
): Annotation[] {
  if (!clipboard) return [];
  const docStore = useDocumentStore.getState();
  const doc = docStore.activeDocId ? docStore.documents.get(docStore.activeDocId) : undefined;
  if (!doc || pageIndex < 0 || pageIndex >= doc.pageCount) return [];
  const identity: DocumentIdentity = { docId: doc.id, instanceId: doc.instanceId };

  const assetStore = useAssetStore.getState();
  for (const [assetId, asset] of clipboard.assets) {
    if (!assetStore.getAsset(identity, assetId)) assetStore.addAsset(identity, asset);
  }

  const groupBounds = getGroupBounds(clipboard.annotations);
  let dx = 0;
  let dy = 0;
  if (groupBounds) {
    const cx = groupBounds.x + groupBounds.width / 2;
    const cy = groupBounds.y + groupBounds.height / 2;
    let desiredX = targetCenter.x - groupBounds.width / 2;
    let desiredY = targetCenter.y - groupBounds.height / 2;
    if (cropBox) {
      const maxX = Math.max(cropBox.x, cropBox.x + cropBox.width - groupBounds.width);
      const maxY = Math.max(cropBox.y, cropBox.y + cropBox.height - groupBounds.height);
      desiredX = Math.max(cropBox.x, Math.min(maxX, desiredX));
      desiredY = Math.max(cropBox.y, Math.min(maxY, desiredY));
    }
    dx = desiredX - groupBounds.x;
    dy = desiredY - groupBounds.y;
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) {
      dx = targetCenter.x - cx;
      dy = targetCenter.y - cy;
    }
  }

  const now = Date.now();
  const annotationStore = useAnnotationStore.getState();
  const startIndex = annotationStore.getPageAnnotations(doc.id, pageIndex).length;
  const copies = clipboard.annotations.map((source) => {
    const moved = translateAnnotation(structuredClone(source), dx, dy);
    return { ...moved, id: nanoid(), pageIndex, createdAt: now, updatedAt: now } as Annotation;
  });

  const actions: HistoryActionDraft[] = copies.map((ann, i) => ({
    type: 'ADD_ANNOTATION',
    docId: doc.id,
    pageIndex,
    annotationId: ann.id,
    index: startIndex + i,
    before: null,
    after: ann,
  }));
  for (const ann of copies) annotationStore.addAnnotation(doc.id, ann);
  useHistoryStore.getState().push(actions.length === 1 ? actions[0] : makeBatchAction(doc.id, actions));
  useSelectionStore.getState().setSelection(identity, pageIndex, copies.map((a) => a.id));
  return copies;
}

/**
 * Paste whatever is currently on the clipboard (in-app annotations, in-app
 * screenshot/image, or system clipboard image) centered right at `targetPdfPt`.
 */
export async function pasteAtPoint(
  identity: DocumentIdentity,
  pageIndex: number,
  targetPdfPt: PdfPoint,
  cropBox: { xMin: number; yMin: number; xMax: number; yMax: number; width: number; height: number },
): Promise<boolean> {
  const system = await readSystemClipboard();
  const useSystem = system !== null && !(await isOwnSystemClip(system));

  if (useSystem && system.kind === 'text') {
    return pasteTextAt(identity, pageIndex, targetPdfPt, cropBox, system.text);
  }

  if (!useSystem && clipboard) {
    const pasted = pasteAnnotationsAt(pageIndex, targetPdfPt, {
      x: cropBox.xMin,
      y: cropBox.yMin,
      width: cropBox.width,
      height: cropBox.height,
    });
    return pasted.length > 0;
  }

  let imgData: ArrayBuffer | null = null;
  let mimeType = 'image/png';
  let preferredSize: { width: number; height: number } | undefined;

  if (useSystem && system.kind === 'image') {
    imgData = system.data;
    mimeType = system.mimeType;
  } else if (imageClipboard) {
    imgData = imageClipboard.data.slice(0);
    mimeType = imageClipboard.mimeType;
    preferredSize = imageClipboard.preferredSizePt;
  }

  if (!imgData) {
    notifyUser('info', 'Nothing to paste — copy something here, on your Mac or in another app first.');
    return false;
  }

  const asset = await normalizeAndCreateImageAsset(imgData, mimeType, { compactPhotos: true });
  const currentDoc = useDocumentStore.getState().documents.get(identity.docId);
  if (!currentDoc || currentDoc.instanceId !== identity.instanceId || pageIndex >= currentDoc.pageCount) {
    return false;
  }

  let width = preferredSize?.width ?? asset.width;
  let height = preferredSize?.height ?? asset.height;
  const maxW = cropBox.width * 0.92;
  const maxH = cropBox.height * 0.92;
  if (preferredSize) {
    if (width > maxW || height > maxH) {
      const s = Math.min(maxW / width, maxH / height);
      width *= s;
      height *= s;
    }
  }
  const bounds = preferredSize
    ? {
        x: Math.max(cropBox.xMin, Math.min(cropBox.xMax - width, targetPdfPt.x - width / 2)),
        y: Math.max(cropBox.yMin, Math.min(cropBox.yMax - height, targetPdfPt.y - height / 2)),
        width,
        height,
      }
    : calculateDefaultImageBounds(asset.width, asset.height, cropBox, targetPdfPt);

  useAssetStore.getState().addAsset(identity, asset);
  const now = Date.now();
  const ann: ImageAnnotation = {
    id: nanoid(),
    pageIndex,
    type: 'image',
    color: '#000000',
    opacity: 1,
    locked: false,
    createdAt: now,
    updatedAt: now,
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    assetId: asset.id,
  };
  useAnnotationStore.getState().addAnnotation(identity.docId, ann);
  useHistoryStore.getState().push(makeAddAction(identity.docId, ann));
  useSelectionStore.getState().selectAnnotation(identity, pageIndex, ann.id);
  return true;
}

/** True when the system clipboard still holds what MaliPDF put there with the in-app copy. */
async function isOwnSystemClip(system: SystemClip): Promise<boolean> {
  if (system.kind === 'text') {
    // ⌘C marker (also a stale one from an earlier session: never paste it as text).
    if (system.text.startsWith(MARKER_PREFIX)) return true;
    return false;
  }
  if (!systemCopySize || (!clipboard && !imageClipboard)) return false;
  const size = await imageSize(system.data, system.mimeType);
  return !!size && size.width === systemCopySize.width && size.height === systemCopySize.height;
}

/** Longest text pasted into one text box. */
const MAX_PASTED_TEXT = 20_000;

/** Text box for pasted text, with the Text tool's style; top-left corner at `topLeft`. */
export function buildPastedTextAnnotation(
  pageIndex: number,
  topLeft: PdfPoint,
  cropBox: { xMin: number; yMin: number; xMax: number; yMax: number; width: number; height: number },
  rawText: string,
): TextAnnotation | null {
  const content = rawText.replace(/\r\n?/g, '\n').slice(0, MAX_PASTED_TEXT).replace(/\s+$/, '');
  if (!content.trim()) return null;
  const opts = useUIStore.getState().toolOptions.text;
  const style = {
    fontFamily: opts.fontFamily,
    fontSize: opts.fontSize,
    bold: opts.bold,
    italic: opts.italic,
    underline: opts.underline,
    align: opts.align,
    color: opts.color,
    backgroundColor: opts.backgroundColor,
    borderColor: opts.borderColor ?? 'transparent',
    borderWidth: opts.borderWidth ?? 0,
    listStyle: opts.listStyle ?? 'none',
  };
  let measure: (text: string) => number;
  try {
    measure = canvasMeasure(style);
  } catch {
    measure = (text: string) => text.length * style.fontSize * 0.5;
  }
  const maxWidth = Math.max(80, Math.min(cropBox.width * 0.8, cropBox.xMax - topLeft.x - 8));
  const size = autoSizeTextBox({ content, fontSize: style.fontSize, listStyle: style.listStyle }, measure, maxWidth);
  const x = Math.max(cropBox.xMin, Math.min(cropBox.xMax - size.width, topLeft.x));
  const top = Math.min(cropBox.yMax, Math.max(cropBox.yMin + size.height, topLeft.y));
  const now = Date.now();
  return {
    id: nanoid(), pageIndex, type: 'text',
    bounds: { x, y: top - size.height, width: size.width, height: size.height },
    content,
    ...style,
    opacity: 1,
    locked: false, createdAt: now, updatedAt: now,
  };
}

/** Paste text as a new text box whose top-left corner is where the user tapped. */
export function pasteTextAt(
  identity: DocumentIdentity,
  pageIndex: number,
  targetPdfPt: PdfPoint,
  cropBox: { xMin: number; yMin: number; xMax: number; yMax: number; width: number; height: number },
  text: string,
): boolean {
  const doc = useDocumentStore.getState().documents.get(identity.docId);
  if (!doc || doc.instanceId !== identity.instanceId || pageIndex >= doc.pageCount) return false;
  const ann = buildPastedTextAnnotation(pageIndex, targetPdfPt, cropBox, text);
  if (!ann) return false;
  useAnnotationStore.getState().addAnnotation(identity.docId, ann);
  useHistoryStore.getState().push(makeAddAction(identity.docId, ann));
  useSelectionStore.getState().selectAnnotation(identity, pageIndex, ann.id);
  return true;
}

/** Duplicate the selection in place (slightly offset). Leaves the clipboard alone. */
export function duplicateSelection(): Annotation[] {
  const context = getActiveSelection();
  if (!context) return [];
  const assets = new Map<string, ImageAsset>();
  const assetStore = useAssetStore.getState();
  for (const ann of context.annotations) {
    if (ann.type === 'image') {
      const asset = assetStore.getAsset(context.identity, ann.assetId);
      if (asset) assets.set(asset.id, asset);
    }
  }
  // Duplicate onto the selection's own page, even if another page is active.
  const docStore = useDocumentStore.getState();
  if (docStore.activeDocId !== context.identity.docId) return [];
  return insertCopiesOnPage(context, assets);
}

function insertCopiesOnPage(context: SelectionContext, assets: Map<string, ImageAsset>): Annotation[] {
  return insertCopies(context.annotations, assets, context.pageIndex, PASTE_OFFSET);
}

/** Delete the active selection in one undoable step. */
export function deleteSelection(): boolean {
  const context = getActiveSelection();
  if (!context) return false;
  removeAnnotations(context);
  return true;
}

export interface SelectionStylePatch {
  color?: string;
  fillColor?: string;
  strokeWidth?: number;
  width?: number;
  opacity?: number;
}

/** Update stroke color, fill color, thickness, or opacity of selected annotations in one undoable step. */
export function styleSelection(patch: SelectionStylePatch): boolean {
  const context = getActiveSelection();
  if (!context) return false;
  const { identity, pageIndex, annotations } = context;
  const annotationStore = useAnnotationStore.getState();
  const actions: HistoryActionDraft[] = [];
  const now = Date.now();

  for (const ann of annotations) {
    const next = structuredClone(ann) as unknown as Record<string, unknown>;
    let changed = false;

    if (patch.color !== undefined && 'color' in ann && ann.type !== 'image') {
      if (next.color !== patch.color) {
        next.color = patch.color;
        changed = true;
      }
    }
    if (patch.fillColor !== undefined && (ann.type === 'freeform' || (ann.type === 'shape' && ann.shapeKind !== 'line' && ann.shapeKind !== 'arrow'))) {
      if (next.fillColor !== patch.fillColor) {
        next.fillColor = patch.fillColor;
        changed = true;
      }
    }
    if (patch.strokeWidth !== undefined) {
      if (ann.type === 'shape' || ann.type === 'freeform' || ann.type === 'measure') {
        if (next.strokeWidth !== patch.strokeWidth) {
          next.strokeWidth = patch.strokeWidth;
          changed = true;
        }
      } else if (ann.type === 'stroke' || ann.type === 'highlight') {
        if (next.width !== patch.strokeWidth) {
          next.width = patch.strokeWidth;
          changed = true;
        }
      }
    }
    if (patch.width !== undefined && (ann.type === 'stroke' || ann.type === 'highlight')) {
      if (next.width !== patch.width) {
        next.width = patch.width;
        changed = true;
      }
    }
    if (patch.opacity !== undefined && 'opacity' in ann) {
      if (next.opacity !== patch.opacity) {
        next.opacity = patch.opacity;
        changed = true;
      }
    }

    if (!changed) continue;
    next.updatedAt = now;
    const before = structuredClone(ann);
    const after = next as unknown as Annotation;
    annotationStore.replaceAnnotation(identity.docId, pageIndex, after);
    actions.push({
      type: 'UPDATE_ANNOTATION',
      docId: identity.docId,
      pageIndex,
      annotationId: ann.id,
      before,
      after,
    });
  }

  if (actions.length === 0) return false;
  useHistoryStore.getState().push(actions.length === 1 ? actions[0] : makeBatchAction(identity.docId, actions));
  return true;
}

/** Recolor all colorable annotations in the active selection as one undoable step. */
export function recolorSelection(color: string): boolean {
  return styleSelection({ color });
}

/**
 * Move the active selection from its current page to `targetPageIndex` as one
 * atomic undoable step. Works for photos (images), strokes, shapes, text boxes,
 * and lasso groups alike.
 *
 * If `targetCenterPdf` is given (e.g. from dragging across pages), the group is
 * centered on that PDF point on the target page; otherwise coordinates are kept.
 */
export function moveSelectionToPage(
  targetPageIndex: number,
  targetCenterPdf?: { x: number; y: number },
): Annotation[] {
  const context = getActiveSelection();
  if (!context) return [];
  const { identity, pageIndex: sourcePageIndex, annotations } = context;
  if (sourcePageIndex === targetPageIndex) return [];

  const docStore = useDocumentStore.getState();
  const doc = docStore.documents.get(identity.docId);
  if (!doc || targetPageIndex < 0 || targetPageIndex >= doc.pageCount) return [];

  let dx = 0;
  let dy = 0;
  if (targetCenterPdf) {
    const bounds = getGroupBounds(annotations);
    if (bounds) {
      dx = targetCenterPdf.x - (bounds.x + bounds.width / 2);
      dy = targetCenterPdf.y - (bounds.y + bounds.height / 2);
    }
  }

  const annotationStore = useAnnotationStore.getState();
  const sourceList = annotationStore.getPageAnnotations(identity.docId, sourcePageIndex);
  const doomed = new Set(annotations.map((a) => a.id));
  const remainingSource: Annotation[] = [];
  const actions: HistoryActionDraft[] = [];
  for (const ann of sourceList) {
    if (doomed.has(ann.id)) {
      actions.push(makeRemoveAction(identity.docId, ann, remainingSource.length));
    } else {
      remainingSource.push(ann);
    }
  }

  const now = Date.now();
  const targetStartIdx = annotationStore.getPageAnnotations(identity.docId, targetPageIndex).length;
  const moved: Annotation[] = annotations.map((ann) => {
    const shifted = dx !== 0 || dy !== 0 ? translateAnnotation(structuredClone(ann), dx, dy) : structuredClone(ann);
    return { ...shifted, pageIndex: targetPageIndex, updatedAt: now } as Annotation;
  });

  annotationStore.setPageAnnotations(identity.docId, sourcePageIndex, remainingSource);
  moved.forEach((ann, i) => {
    annotationStore.addAnnotation(identity.docId, ann);
    actions.push({
      type: 'ADD_ANNOTATION',
      docId: identity.docId,
      pageIndex: targetPageIndex,
      annotationId: ann.id,
      index: targetStartIdx + i,
      before: null,
      after: ann,
    });
  });

  useHistoryStore.getState().push(makeBatchAction(identity.docId, actions));
  useSelectionStore.getState().setSelection(identity, targetPageIndex, moved.map((a) => a.id));
  docStore.setActivePage(identity.docId, targetPageIndex);
  return moved;
}

/** Reorder selected annotations to the top or bottom of the page's z-order. */
export function reorderSelectionLayer(direction: 'front' | 'back'): boolean {
  const context = getActiveSelection();
  if (!context) return false;
  const { identity, pageIndex, annotations } = context;
  const annotationStore = useAnnotationStore.getState();
  const current = annotationStore.getPageAnnotations(identity.docId, pageIndex);
  if (current.length < 2) return false;

  const selectedIds = new Set(annotations.map((a) => a.id));
  const selected = current.filter((a) => selectedIds.has(a.id));
  const others = current.filter((a) => !selectedIds.has(a.id));
  const reordered = direction === 'front' ? [...others, ...selected] : [...selected, ...others];

  const unchanged = reordered.every((a, i) => a.id === current[i].id);
  if (unchanged) return false;

  annotationStore.setPageAnnotations(identity.docId, pageIndex, reordered);
  return true;
}

/** Test helper. */
export function resetAnnotationClipboard(): void {
  clipboard = null;
  imageClipboard = null;
  systemCopySize = null;
}

/**
 * Snapshot tool: copy a region of a page — the PDF and the annotations on
 * it — to the clipboard as a sharp PNG, ready to paste here or elsewhere.
 */
import { useAnnotationStore } from '../store/annotationStore';
import { useAssetStore } from '../store/assetStore';
import { useHistoryStore, makeAddAction } from '../store/historyStore';
import { useSelectionStore } from '../store/selectionStore';
import { getDocumentProxy } from '../pdf/documentManager';
import { createPageTransform, pdfRectToScreenBounds } from '../pdf/coordinateTransform';
import { isMultiplyAnnotation, renderAnnotations } from '../pdf/annotationRenderer';
import { normalizeAndCreateImageAsset } from '../pdf/imageUtils';
import type { ImageAnnotation, PdfRect } from '../types/annotations';
import type { DocumentIdentity } from '../types/documentSession';
import { copyImageToClipboard, rememberSystemCopy } from './clipboardCommands';
import { writeSystemClipboardImage } from '../platform/systemClipboard';
import type { Annotation } from '../types/annotations';
import { isTabletMode } from '../platform/touchMode';
import { nanoid } from '../utils/nanoid';
import { errorMessage, notifyUser } from '../utils/notify';

/** Pixels per PDF point in the snapshot (≈ 216 dpi). */
const SNAPSHOT_SCALE = 3;
/** Longest side, so huge regions stay within canvas limits. */
const MAX_SIDE = 8000;

export async function renderSnapshot(identity: DocumentIdentity, pageIndex: number, rect: PdfRect | null, rotation = 0, pixelsPerPoint = SNAPSHOT_SCALE): Promise<HTMLCanvasElement> {
  const proxy = getDocumentProxy(identity);
  if (!proxy) throw new Error('The document is not open.');
  const page = await proxy.getPage(pageIndex + 1);
  if (!rect) {
    // The whole page (its crop box).
    const [x0, y0, x1, y1] = page.view;
    rect = { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
  }
  const unit = pdfRectToScreenBounds(rect, createPageTransform(page, { scale: 1, displayRotation: rotation }));
  const scale = Math.min(pixelsPerPoint, MAX_SIDE / Math.max(unit.width, unit.height, 1));
  const transform = createPageTransform(page, { scale, displayRotation: rotation });
  const region = pdfRectToScreenBounds(rect, transform);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(region.width));
  canvas.height = Math.max(1, Math.round(region.height));
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Could not draw the snapshot.');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({
    canvasContext: ctx,
    viewport: transform.viewport,
    transform: [1, 0, 0, 1, -region.x, -region.y],
  }).promise;
  const visible = useAnnotationStore.getState().getPageAnnotations(identity.docId, pageIndex).filter((a) => !a.hidden);
  const ordered = [
    ...visible.filter((a) => a.type === 'image'),
    ...visible.filter(isMultiplyAnnotation),
    ...visible.filter((a) => a.type !== 'image' && !isMultiplyAnnotation(a)),
  ];
  ctx.save();
  ctx.translate(-region.x, -region.y);
  renderAnnotations(ctx, ordered, transform, 1, identity);
  ctx.restore();
  return canvas;
}

/** Copy `rect` (PDF space) of a page to both the in-app and system clipboard. */
export async function copySnapshot(identity: DocumentIdentity, pageIndex: number, rect: PdfRect, rotation = 0): Promise<boolean> {
  try {
    const canvas = await renderSnapshot(identity, pageIndex, rect, rotation);
    const pixels = { width: canvas.width, height: canvas.height };
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
    canvas.width = canvas.height = 0;
    if (!blob) throw new Error('Could not make the image.');
    const buf = await blob.arrayBuffer();
    copyImageToClipboard(buf, 'image/png', { width: rect.width, height: rect.height });
    const onSystem = await writeSystemClipboardImage(blob);
    rememberSystemCopy(onSystem ? pixels : null);
    notifyUser(
      'success',
      isTabletMode()
        ? 'Screenshot copied. Long-press the page with a finger and tap Paste, or paste it in any app.'
        : 'Snapshot copied. Paste it with ⌘V — here, in Notes, Word or anywhere.',
    );
    return true;
  } catch (error) {
    notifyUser('error', `The snapshot could not be copied: ${errorMessage(error)}`);
    return false;
  }
}

/**
 * Share an area screenshot: the iPad share sheet (AirDrop, Messages, Photos…),
 * the system share sheet where the browser has one, otherwise a PNG download.
 */
export async function shareSnapshot(identity: DocumentIdentity, pageIndex: number, rect: PdfRect, rotation = 0): Promise<boolean> {
  try {
    const canvas = await renderSnapshot(identity, pageIndex, rect, rotation);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
    canvas.width = canvas.height = 0;
    if (!blob) throw new Error('Could not make the image.');
    const stamp = new Date().toISOString().slice(0, 19).replace('T', ' ').replace(/:/g, '.');
    const name = `MaliPDF ${stamp}.png`;
    const api = window.electronAPI;
    if (api?.shareImage) {
      await api.shareImage(name, await blob.arrayBuffer());
      return true;
    }
    const file = new File([blob], name, { type: 'image/png' });
    if (typeof navigator.canShare === 'function' && navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: name });
      } catch (error) {
        if ((error as Error)?.name !== 'AbortError') throw error;
      }
      return true;
    }
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    notifyUser('success', 'Screenshot saved to Downloads.');
    return true;
  } catch (error) {
    notifyUser('error', `The screenshot could not be shared: ${errorMessage(error)}`);
    return false;
  }
}

/** Capture `rect` (PDF space) and insert it immediately as a movable/resizable image annotation. */
export async function insertSnapshotAsImage(identity: DocumentIdentity, pageIndex: number, rect: PdfRect, rotation = 0): Promise<boolean> {
  try {
    const canvas = await renderSnapshot(identity, pageIndex, rect, rotation);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
    canvas.width = canvas.height = 0;
    if (!blob) throw new Error('Could not make the image.');
    const buf = await blob.arrayBuffer();
    copyImageToClipboard(buf, 'image/png', { width: rect.width, height: rect.height });
    const asset = await normalizeAndCreateImageAsset(buf, 'image/png', { compactPhotos: true });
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
      x: rect.x + 14,
      y: Math.max(0, rect.y - 14),
      width: rect.width,
      height: rect.height,
      assetId: asset.id,
    };
    useAnnotationStore.getState().addAnnotation(identity.docId, ann);
    useHistoryStore.getState().push(makeAddAction(identity.docId, ann));
    useSelectionStore.getState().selectAnnotation(identity, pageIndex, ann.id);
    notifyUser('success', 'Area captured as image.');
    return true;
  } catch (error) {
    notifyUser('error', `The snapshot could not be inserted: ${errorMessage(error)}`);
    return false;
  }
}

/**
 * Puts a picture of copied annotations on the system clipboard (transparent
 * background, ≈216 dpi), so Copy in MaliPDF also pastes into Notes, Mail or
 * the Mac. Inside MaliPDF the exact annotations are pasted instead.
 */
export async function copyAnnotationsPictureToSystem(identity: DocumentIdentity, pageIndex: number, annotations: Annotation[], rect: PdfRect): Promise<void> {
  try {
    const proxy = getDocumentProxy(identity);
    if (!proxy || annotations.length === 0) return;
    const page = await proxy.getPage(pageIndex + 1);
    const unit = pdfRectToScreenBounds(rect, createPageTransform(page, { scale: 1, displayRotation: 0 }));
    const scale = Math.min(SNAPSHOT_SCALE, MAX_SIDE / Math.max(unit.width, unit.height, 1));
    const transform = createPageTransform(page, { scale, displayRotation: 0 });
    const region = pdfRectToScreenBounds(rect, transform);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(region.width));
    canvas.height = Math.max(1, Math.round(region.height));
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const visible = annotations.filter((a) => !a.hidden);
    ctx.translate(-region.x, -region.y);
    renderAnnotations(ctx, [
      ...visible.filter((a) => a.type === 'image'),
      ...visible.filter(isMultiplyAnnotation),
      ...visible.filter((a) => a.type !== 'image' && !isMultiplyAnnotation(a)),
    ], transform, 1, identity);
    const pixels = { width: canvas.width, height: canvas.height };
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
    canvas.width = canvas.height = 0;
    if (!blob) return;
    if (await writeSystemClipboardImage(blob)) rememberSystemCopy(pixels);
  } catch {
    // The in-app copy still works.
  }
}

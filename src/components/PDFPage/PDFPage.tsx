/**
 * Lightweight page slot plus virtualized heavy PDF/annotation render layers.
 * PageTransform remains the single coordinate source whenever content is mounted.
 *
 * Zoom smoothness: when re-rendering the same `page` at a new zoom/rotation,
 * the already-displayed `pdfCanvasRef` bitmap is kept visible and hardware-scaled
 * via CSS while an offscreen canvas rasterizes the new resolution (prioritizing
 * pages currently visible in the viewport over overscan buffer pages), then
 * swaps in atomically with zero blank flash or skeleton flicker.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PDFPageProxy, RenderTask } from 'pdfjs-dist';
import { renderPage } from '../../pdf/renderer';
import { createPageTransform } from '../../pdf/coordinateTransform';
import { releaseCanvas } from '../../pdf/canvasMemory';
import { getPageSlotSize } from '../../pdf/pageVirtualization';
import type { PageLayout } from '../../types/documentSession';
import AnnotationCanvas from '../AnnotationCanvas/AnnotationCanvas';
import { SearchHighlights } from './SearchHighlights';
import { PdfDetailLayer } from './PdfDetailLayer';
import { FormLayer } from './FormLayer';
import { LinkLayer } from './LinkLayer';
import { useUIStore } from '../../store/uiStore';
import styles from './PDFPage.module.css';

export const PAGE_RENDER_WATCHDOG_MS = 12_000;
export const PAGE_RENDER_MAX_RETRIES = 2;

interface PDFPageProps {
  docId: string;
  instanceId: number;
  pageIndex: number;
  page: PDFPageProxy | null;
  layout: PageLayout | null;
  fallbackLayout: PageLayout | null;
  scale: number;
  displayRotation?: number;
  renderEnabled: boolean;
  onSlotElement?: (pageIndex: number, element: HTMLDivElement | null) => void;
  onInteractionPinChange?: (pageIndex: number, pinned: boolean) => void;
}

const PDFPage = React.memo<PDFPageProps>(function PDFPage({
  docId,
  instanceId,
  pageIndex,
  page,
  layout,
  fallbackLayout,
  scale,
  displayRotation = 0,
  renderEnabled,
  onSlotElement,
  onInteractionPinChange,
}) {
  const pageTheme = useUIStore((state) => state.pageTheme);
  const slotElementRef = useRef<HTMLDivElement | null>(null);
  const pdfCanvasRef = useRef<HTMLCanvasElement>(null);
  const renderTaskRef = useRef<RenderTask | null>(null);
  const renderedPageRef = useRef<PDFPageProxy | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [renderAttempt, setRenderAttempt] = useState(0);
  const autoRetriesRef = useRef(0);

  const transform = useMemo(
    () => page && renderEnabled
      ? createPageTransform(page, { scale, displayRotation })
      : null,
    [page, scale, displayRotation, renderEnabled],
  );

  const slotSize = useMemo(
    () => getPageSlotSize(layout, fallbackLayout, scale, displayRotation),
    [layout, fallbackLayout, scale, displayRotation],
  );
  const width = transform?.cssWidth ?? slotSize.width;
  const height = transform?.cssHeight ?? slotSize.height;

  const searchIdentity = useMemo(() => ({ docId, instanceId }), [docId, instanceId]);

  const setSlotRef = useCallback((element: HTMLDivElement | null) => {
    slotElementRef.current = element;
    onSlotElement?.(pageIndex, element);
  }, [onSlotElement, pageIndex]);

  // Release canvas memory strictly on component unmount
  useEffect(() => () => {
    renderedPageRef.current = null;
    releaseCanvas(pdfCanvasRef.current);
  }, []);

  useEffect(() => {
    const canvas = pdfCanvasRef.current;
    if (!renderEnabled || !page || !transform || !canvas) {
      renderTaskRef.current?.cancel();
      renderTaskRef.current = null;
      renderedPageRef.current = null;
      releaseCanvas(canvas);
      setIsLoading(true);
      setRenderError(null);
      return;
    }

    let disposed = false;
    let startTimer: number | null = null;
    let watchdog: number | null = null;
    let offscreen: HTMLCanvasElement | null = null;

    renderTaskRef.current?.cancel();
    renderTaskRef.current = null;
    setRenderError(null);

    const hasExistingBitmap = renderedPageRef.current === page && canvas.width > 0 && canvas.height > 0;
    if (!hasExistingBitmap) {
      setIsLoading(true);
    }

    const startRender = () => {
      startTimer = null;
      if (disposed) return;

      const targetCanvas = hasExistingBitmap ? document.createElement('canvas') : canvas;
      if (hasExistingBitmap) {
        offscreen = targetCanvas;
      }

      let task: RenderTask;
      try {
        task = renderPage({ canvas: targetCanvas, page, transform });
      } catch {
        if (offscreen) {
          releaseCanvas(offscreen);
          offscreen = null;
        }
        if (!hasExistingBitmap) {
          setRenderError('Failed to render page');
          setIsLoading(false);
        }
        return;
      }
      renderTaskRef.current = task;

      watchdog = window.setTimeout(() => {
        if (disposed || renderTaskRef.current !== task) return;
        disposed = true;
        task.cancel();
        renderTaskRef.current = null;
        if (offscreen) {
          releaseCanvas(offscreen);
          offscreen = null;
        }
        if (autoRetriesRef.current < PAGE_RENDER_MAX_RETRIES) {
          autoRetriesRef.current += 1;
          setRenderAttempt((n) => n + 1);
        } else if (!hasExistingBitmap) {
          setRenderError('Page could not be displayed');
          setIsLoading(false);
        }
      }, PAGE_RENDER_WATCHDOG_MS);

      void task.promise.then(
        () => {
          if (watchdog !== null) window.clearTimeout(watchdog);
          if (disposed || renderTaskRef.current !== task) {
            if (offscreen) {
              releaseCanvas(offscreen);
              offscreen = null;
            }
            return;
          }
          renderTaskRef.current = null;
          if (offscreen) {
            canvas.width = offscreen.width;
            canvas.height = offscreen.height;
            canvas.style.width = `${transform.cssWidth}px`;
            canvas.style.height = `${transform.cssHeight}px`;
            canvas.getContext('2d')?.drawImage(offscreen, 0, 0);
            releaseCanvas(offscreen);
            offscreen = null;
          }
          renderedPageRef.current = page;
          autoRetriesRef.current = 0;
          setIsLoading(false);
        },
        (error: unknown) => {
          if (watchdog !== null) window.clearTimeout(watchdog);
          if (offscreen) {
            releaseCanvas(offscreen);
            offscreen = null;
          }
          if (disposed || (error instanceof Error && error.name === 'RenderingCancelledException')) {
            return;
          }
          if (renderTaskRef.current === task) renderTaskRef.current = null;
          if (!hasExistingBitmap) {
            setRenderError('Failed to render page');
            setIsLoading(false);
          }
        },
      );
    };

    if (hasExistingBitmap) {
      // Coalesce rapid zoom steps and prioritize pages currently visible on screen
      // so offscreen overscan pages never starve the active lecture page!
      let inViewport = true;
      const el = slotElementRef.current;
      if (el && typeof window !== 'undefined') {
        const rect = el.getBoundingClientRect();
        inViewport = rect.bottom > -80 && rect.top < window.innerHeight + 80;
      }
      const delayMs = inViewport ? 45 : 210;
      startTimer = window.setTimeout(startRender, delayMs);
    } else {
      startRender();
    }

    return () => {
      disposed = true;
      if (startTimer !== null) window.clearTimeout(startTimer);
      if (watchdog !== null) window.clearTimeout(watchdog);
      renderTaskRef.current?.cancel();
      renderTaskRef.current = null;
      if (offscreen) {
        releaseCanvas(offscreen);
        offscreen = null;
      }
    };
  }, [page, transform, renderEnabled, renderAttempt]);

  const handlePinChange = useCallback((pinned: boolean) => {
    onInteractionPinChange?.(pageIndex, pinned);
  }, [onInteractionPinChange, pageIndex]);

  return (
    <div
      ref={setSlotRef}
      className={styles.pageContainer}
      style={{ width }}
      data-doc-id={docId}
      data-instance-id={instanceId}
      data-page-index={pageIndex}
    >
      <div
        data-page-surface="true"
        className={`${styles.pageSurface} ${pageTheme === 'dark' ? styles.pageDark : pageTheme === 'sepia' ? styles.pageSepia : ''}`}
        style={{ width, height }}
      >
        {renderEnabled && transform && (
          <>
            <canvas
              ref={pdfCanvasRef}
              className={styles.pdfCanvas}
              style={{ width, height }}
            />
            {page && !isLoading && <PdfDetailLayer page={page} transform={transform} />}
            <SearchHighlights
              identity={searchIdentity}
              pageIndex={pageIndex}
              transform={transform}
            />
            <AnnotationCanvas
              docId={docId}
              instanceId={instanceId}
              pageIndex={pageIndex}
              transform={transform}
              onInteractionPinChange={handlePinChange}
            />
            {page && !isLoading && <LinkLayer page={page} transform={transform} docId={docId} instanceId={instanceId} />}
            {page && !isLoading && <FormLayer page={page} transform={transform} docId={docId} />}
          </>
        )}

        {renderEnabled && isLoading && !renderError && (
          <div className={styles.loadingOverlay}>
            <div className={styles.loadingSkeleton} />
          </div>
        )}

        {renderEnabled && renderError && (
          <div className={styles.errorOverlay}>
            <span>{renderError}</span>
            <button
              type="button"
              className={styles.retryButton}
              onClick={() => {
                autoRetriesRef.current = 0;
                setRenderAttempt((n) => n + 1);
              }}
            >
              Retry
            </button>
          </div>
        )}
      </div>

      <div className={styles.pageLabel}>{pageIndex + 1}</div>
    </div>
  );
});

export default PDFPage;

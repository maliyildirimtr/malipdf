/**
 * Floating Apple-style quick menus for canvas empty-tap (Paste, Area Screenshot,
 * Insert Image, Text) and dragged PDF region capture (Copy Screenshot, Insert as Image).
 */

import React, { useLayoutEffect, useRef, useState } from 'react';
import ReactDOM from 'react-dom';
import { Camera, ClipboardPaste, ImagePlus, Share, Type, X } from 'lucide-react';
import styles from './LassoActionBar.module.css';

interface CanvasTapMenuProps {
  screenX: number;
  screenY: number;
  canvasRef: React.RefObject<HTMLElement>;
  hasClipboard: boolean;
  onPaste: () => void;
  onAreaScreenshot: () => void;
  onInsertImage: () => void;
  onInsertText: () => void;
  onClose: () => void;
}

export function CanvasTapMenu({
  screenX,
  screenY,
  canvasRef,
  hasClipboard,
  onPaste,
  onAreaScreenshot,
  onInsertImage,
  onInsertText,
  onClose,
}: CanvasTapMenuProps) {
  const barRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  useLayoutEffect(() => {
    const update = () => {
      const canvasEl = canvasRef.current;
      const barEl = barRef.current;
      if (!canvasEl) return;
      const canvasRect = canvasEl.getBoundingClientRect();
      const barW = barEl?.offsetWidth || 320;
      const barH = barEl?.offsetHeight || 46;

      const anchorX = canvasRect.left + screenX;
      const anchorY = canvasRect.top + screenY;
      const vw = window.visualViewport?.width ?? window.innerWidth;
      const vh = window.visualViewport?.height ?? window.innerHeight;
      const margin = 12;
      const topSafe = 72;

      let top = anchorY - barH - 14;
      if (top < topSafe) {
        top = Math.min(vh - barH - margin, anchorY + 14);
      }
      const left = Math.max(margin, Math.min(vw - barW - margin, anchorX - barW / 2));
      setPos({ left, top });
    };

    update();
    window.addEventListener('scroll', onClose, { passive: true, capture: true });
    window.addEventListener('resize', update, { passive: true });
    return () => {
      window.removeEventListener('scroll', onClose, { capture: true });
      window.removeEventListener('resize', update);
    };
  }, [screenX, screenY, canvasRef, onClose]);

  const stop = (e: React.PointerEvent | React.MouseEvent | React.TouchEvent) => {
    e.stopPropagation();
  };

  return ReactDOM.createPortal(
    <div
      ref={barRef}
      data-keeps-selection="true"
      className={styles.wrapper}
      style={pos ? { left: pos.left, top: pos.top } : { opacity: 0, pointerEvents: 'none' }}
      onPointerDown={stop}
      onMouseDown={stop}
      onTouchStart={stop}
      onClick={stop}
      role="toolbar"
      aria-label="Canvas actions"
    >
      <div className={styles.bar}>
        <button
          type="button"
          className={`${styles.actionBtn} ${hasClipboard ? styles.actionBtnActive : ''}`}
          onClick={onPaste}
        >
          <ClipboardPaste size={15} />
          <span>Paste</span>
        </button>
        <button type="button" className={styles.actionBtn} onClick={onAreaScreenshot}>
          <Camera size={15} />
          <span>Area Screenshot</span>
        </button>
        <button type="button" className={styles.actionBtn} onClick={onInsertImage}>
          <ImagePlus size={15} />
          <span>Image</span>
        </button>
        <button type="button" className={styles.actionBtn} onClick={onInsertText}>
          <Type size={15} />
          <span>Text</span>
        </button>
      </div>
    </div>,
    document.body,
  );
}

interface RegionCaptureBarProps {
  box: { x: number; y: number; width: number; height: number };
  canvasRef: React.RefObject<HTMLElement>;
  onCopyScreenshot: () => void;
  onInsertAsImage: () => void;
  onShare: () => void;
  onCancel: () => void;
}

export function RegionCaptureBar({
  box,
  canvasRef,
  onCopyScreenshot,
  onInsertAsImage,
  onShare,
  onCancel,
}: RegionCaptureBarProps) {
  const barRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  useLayoutEffect(() => {
    const update = () => {
      const canvasEl = canvasRef.current;
      const barEl = barRef.current;
      if (!canvasEl) return;
      const canvasRect = canvasEl.getBoundingClientRect();
      const barW = barEl?.offsetWidth || 340;
      const barH = barEl?.offsetHeight || 46;

      const anchorCenterX = canvasRect.left + box.x + box.width / 2;
      const anchorTop = canvasRect.top + box.y;
      const anchorBottom = canvasRect.top + box.y + box.height;
      const vw = window.visualViewport?.width ?? window.innerWidth;
      const vh = window.visualViewport?.height ?? window.innerHeight;
      const margin = 12;
      const topSafe = 72;

      let top = anchorTop - barH - 12;
      if (top < topSafe) {
        top = Math.min(vh - barH - margin, anchorBottom + 12);
      }
      const left = Math.max(margin, Math.min(vw - barW - margin, anchorCenterX - barW / 2));
      setPos({ left, top });
    };

    update();
    window.addEventListener('scroll', update, { passive: true, capture: true });
    window.addEventListener('resize', update, { passive: true });
    return () => {
      window.removeEventListener('scroll', update, { capture: true });
      window.removeEventListener('resize', update);
    };
  }, [box, canvasRef]);

  const stop = (e: React.PointerEvent | React.MouseEvent | React.TouchEvent) => {
    e.stopPropagation();
  };

  return ReactDOM.createPortal(
    <div
      ref={barRef}
      data-keeps-selection="true"
      className={styles.wrapper}
      style={pos ? { left: pos.left, top: pos.top } : { opacity: 0, pointerEvents: 'none' }}
      onPointerDown={stop}
      onMouseDown={stop}
      onTouchStart={stop}
      onClick={stop}
      role="toolbar"
      aria-label="Area screenshot actions"
    >
      <div className={styles.bar}>
        <button
          type="button"
          className={`${styles.actionBtn} ${styles.actionBtnActive}`}
          onClick={onCopyScreenshot}
        >
          <Camera size={15} />
          <span>Copy Screenshot</span>
        </button>
        <button type="button" className={styles.actionBtn} onClick={onInsertAsImage}>
          <ImagePlus size={15} />
          <span>Insert as Image</span>
        </button>
        <button type="button" className={styles.actionBtn} onClick={onShare}>
          <Share size={15} />
          <span>Share</span>
        </button>
        <button type="button" className={styles.actionBtn} aria-label="Cancel" onClick={onCancel}>
          <X size={15} />
        </button>
      </div>
    </div>,
    document.body,
  );
}

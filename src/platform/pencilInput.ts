/**
 * iPad input rules for "draw with Apple Pencil only".
 *
 * With the setting on, the Pencil draws and a finger scrolls the document
 * natively (with momentum). A finger still taps with the select, text and
 * note tools. A palm resting on the screen while writing does not scroll.
 */
import { useEffect, type RefObject } from 'react';
import type { ToolType } from '../types/annotations';

/** Tools a finger still uses (taps / area capture) when the Pencil does the drawing. */
const FINGER_TAP_TOOLS: ReadonlySet<ToolType> = new Set<ToolType>(['select', 'text', 'note', 'snapshot']);

/** A touch within this time after the Pencil lifted is a resting palm. */
export const PALM_AFTER_PENCIL_MS = 600;

/** Should this pointer scroll the page instead of using the tool? */
export function fingerNavigates(pointerType: string, tool: ToolType, pencilOnly: boolean): boolean {
  return pencilOnly && pointerType === 'touch' && !FINGER_TAP_TOOLS.has(tool);
}

type TouchWithType = Touch & { touchType?: 'stylus' | 'direct' };
const isStylus = (touch: Touch) => (touch as TouchWithType).touchType === 'stylus';

/** Maximum time a stale stylus-down flag can persist without any active stylus touch. */
const STALE_PENCIL_DOWN_MS = 15_000;

/** Decides which touches may scroll: never the Pencil, never a palm next to it. */
export class StylusScrollGuard {
  private pencilDown = false;
  private pencilDownAt = -Infinity;
  private pencilUpAt = -Infinity;

  reset(): void {
    this.pencilDown = false;
  }

  /** True when the touch must not scroll (the caller prevents its default). */
  touchStart(touches: ArrayLike<Touch>, timeStamp: number): boolean {
    const list = Array.from(touches);
    if (list.some(isStylus)) {
      this.pencilDown = true;
      this.pencilDownAt = timeStamp;
      return true;
    }
    // Two-finger pinch/scroll with no active stylus always clears any stale pencilDown flag.
    if (list.length >= 2) {
      this.pencilDown = false;
      return false;
    }
    // Self-heal if WebKit dropped a previous stylus touchend/touchcancel.
    if (this.pencilDown && timeStamp - this.pencilDownAt > STALE_PENCIL_DOWN_MS) {
      this.pencilDown = false;
    }
    const sinceUp = timeStamp - this.pencilUpAt;
    return this.pencilDown || (sinceUp >= 0 && sinceUp < PALM_AFTER_PENCIL_MS);
  }

  touchMove(touches: ArrayLike<Touch>): boolean {
    if (Array.from(touches).some(isStylus)) {
      this.pencilDown = true;
      return true;
    }
    return this.pencilDown;
  }

  touchEnd(changed: ArrayLike<Touch>, timeStamp: number, remainingTouches?: ArrayLike<Touch>): void {
    if (Array.from(changed).some(isStylus)) {
      this.pencilDown = false;
      this.pencilUpAt = timeStamp;
      return;
    }
    // WebKit touchcancel on iPadOS can omit touchType='stylus' in changedTouches.
    // If zero active touches remain on screen, the Pencil is definitely lifted.
    if (remainingTouches !== undefined && remainingTouches.length === 0 && this.pencilDown) {
      this.pencilDown = false;
      this.pencilUpAt = timeStamp;
    }
  }
}

/**
 * Keeps the Pencil (and a resting palm) from scrolling the page while a
 * finger scrolls it — EXCEPT when a single finger touches an interactive
 * selection target (e.g. selected image or resize handle), where scrolling is
 * prevented so the finger can smoothly drag or resize the object.
 * Touch listeners must be non-passive to cancel scrolling.
 */
export function useStylusScrollGuard(
  ref: RefObject<HTMLElement>,
  enabled: boolean,
  shouldBlockFingerTouch?: (clientX: number, clientY: number) => boolean,
): void {
  useEffect(() => {
    const element = ref.current;
    if (!enabled || !element) return;
    const guard = new StylusScrollGuard();
    let fingerManipulating = false;

    const start = (event: TouchEvent) => {
      const hasStylusNow = guard.touchStart(event.touches, event.timeStamp)
        || guard.touchStart(event.changedTouches, event.timeStamp);
      if (hasStylusNow) {
        fingerManipulating = false;
        if (event.cancelable) event.preventDefault();
        return;
      }
      // Two or more fingers -> always allow native pinch-zoom / pan
      if (event.touches.length !== 1) {
        fingerManipulating = false;
        return;
      }
      const t = event.touches[0];
      if (t && shouldBlockFingerTouch?.(t.clientX, t.clientY)) {
        fingerManipulating = true;
        if (event.cancelable) event.preventDefault();
      } else {
        fingerManipulating = false;
      }
    };
    const move = (event: TouchEvent) => {
      if (guard.touchMove(event.touches)) {
        if (event.cancelable) event.preventDefault();
        return;
      }
      if (event.touches.length !== 1) {
        fingerManipulating = false;
        return;
      }
      if (fingerManipulating && event.cancelable) {
        event.preventDefault();
      }
    };
    const end = (event: TouchEvent) => {
      if (event.touches.length === 0) {
        fingerManipulating = false;
      }
      // Clear pencilDown when no stylus touch remains active.
      if (!Array.from(event.touches).some(isStylus)) {
        guard.touchEnd(event.changedTouches, event.timeStamp, event.touches);
      }
    };
    const resetGuard = () => {
      fingerManipulating = false;
      guard.reset();
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') resetGuard();
    };
    element.addEventListener('touchstart', start, { passive: false });
    element.addEventListener('touchmove', move, { passive: false });
    element.addEventListener('touchend', end);
    element.addEventListener('touchcancel', end);
    window.addEventListener('blur', resetGuard);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      element.removeEventListener('touchstart', start);
      element.removeEventListener('touchmove', move);
      element.removeEventListener('touchend', end);
      element.removeEventListener('touchcancel', end);
      window.removeEventListener('blur', resetGuard);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [ref, enabled, shouldBlockFingerTouch]);
}

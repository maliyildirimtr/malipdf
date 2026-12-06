import { describe, expect, it, vi } from 'vitest';
import { fingerNavigates, PALM_AFTER_PENCIL_MS, StylusScrollGuard } from '../pencilInput';
import { base64ToBytes, bytesToBase64, isIpadApp, isIphoneDevice } from '../native';
import { fingerScrollsNow, isIphonePreviewOnly } from '../touchMode';
import { displayDocName, ensurePdfExtension, sanitizeFileName } from '../ipadLibrary';

const pencil = { touchType: 'stylus' } as unknown as Touch;
const finger = { touchType: 'direct' } as unknown as Touch;

describe('iPad: draw with Apple Pencil only', () => {
  it('a finger scrolls with drawing tools but still taps with select, text and note', () => {
    expect(fingerNavigates('touch', 'pen', true)).toBe(true);
    expect(fingerNavigates('touch', 'eraser', true)).toBe(true);
    expect(fingerNavigates('touch', 'select', true)).toBe(false);
    expect(fingerNavigates('touch', 'text', true)).toBe(false);
    expect(fingerNavigates('pen', 'pen', true)).toBe(false);
    expect(fingerNavigates('touch', 'pen', false)).toBe(false);
  });

  it('the Pencil never scrolls; a finger does', () => {
    const guard = new StylusScrollGuard();
    expect(guard.touchStart([finger], 0)).toBe(false);
    expect(guard.touchStart([pencil], 10)).toBe(true);
    expect(guard.touchMove([pencil])).toBe(true);
  });

  it('a palm resting while writing, or just after, does not scroll', () => {
    const guard = new StylusScrollGuard();
    guard.touchStart([pencil], 0);
    expect(guard.touchStart([finger], 50)).toBe(true); // pencil still down
    guard.touchEnd([pencil], 100);
    expect(guard.touchStart([finger], 100 + PALM_AFTER_PENCIL_MS - 1)).toBe(true);
    expect(guard.touchStart([finger], 100 + PALM_AFTER_PENCIL_MS + 1)).toBe(false);
  });

  it('self-heals stuck pencilDown when touchcancel omits stylus or two fingers pinch', () => {
    const guard = new StylusScrollGuard();
    guard.touchStart([pencil], 0);
    // WebKit touchcancel sometimes omits touchType='stylus' in changedTouches when all touches end
    guard.touchEnd([finger], 100, []);
    expect(guard.touchStart([finger], 100 + PALM_AFTER_PENCIL_MS + 10)).toBe(false);

    // Two-finger pinch with no active stylus clears a stale pencilDown immediately
    guard.touchStart([pencil], 1000);
    expect(guard.touchStart([finger, finger], 1050)).toBe(false);
    expect(guard.touchMove([finger, finger])).toBe(false);

    // Explicit reset (window blur / app switch) clears pencilDown
    guard.touchStart([pencil], 2000);
    guard.reset();
    expect(guard.touchMove([finger])).toBe(false);
  });
});

describe('iPad bridge helpers', () => {
  it('round-trips binary data through base64', () => {
    const bytes = new Uint8Array(70_000).map((_, i) => (i * 31) & 0xff);
    expect(base64ToBytes(bytesToBase64(bytes))).toEqual(bytes);
    expect(base64ToBytes('data:image/png;base64,AAEC')).toEqual(new Uint8Array([0, 1, 2]));
  });

  it('is off outside the iPad app', () => {
    expect(isIpadApp()).toBe(false);
    expect(isIphoneDevice()).toBe(false);
  });

  it('scrolls with 1 finger in iPhone Preview mode and draws with 1 finger when iPhone PDF Editing is ON', () => {
    const previewState = { tabletMode: true, pencilOnly: true, iphoneEditMode: false } as any;
    const editState = { tabletMode: true, pencilOnly: true, iphoneEditMode: true } as any;
    expect(fingerScrollsNow(previewState)).toBe(true);

    try {
      vi.stubGlobal('window', {
        location: { search: '' },
        screen: { width: 402, height: 874 },
        Capacitor: { isNativePlatform: () => true, getPlatform: () => 'ios' },
      });
      vi.stubGlobal('navigator', {
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)',
      });
      expect(isIphoneDevice()).toBe(true);
      expect(isIphonePreviewOnly(previewState)).toBe(true);
      expect(fingerScrollsNow(previewState)).toBe(true);
      expect(isIphonePreviewOnly(editState)).toBe(false);
      expect(fingerScrollsNow(editState)).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('iPad library filename helpers', () => {
  it('sanitizes disallowed filesystem characters and falls back cleanly', () => {
    expect(sanitizeFileName('Lecture 1: Intro/Notes*?.pdf')).toBe('Lecture 1- Intro-Notes--.pdf');
    expect(sanitizeFileName('   ')).toBe('Untitled');
  });

  it('adds .pdf extension only once and strips it for display', () => {
    expect(ensurePdfExtension('Linear Algebra')).toBe('Linear Algebra.pdf');
    expect(ensurePdfExtension('Linear Algebra.PDF')).toBe('Linear Algebra.PDF');
    expect(displayDocName('Linear Algebra.pdf')).toBe('Linear Algebra');
  });
});

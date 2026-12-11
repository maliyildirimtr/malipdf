/**
 * The system clipboard on every platform (iPad app, Electron, browser).
 *
 * On the iPad app the native Capacitor Clipboard plugin is used: WKWebView
 * blocks the async web clipboard outside a direct user gesture, and only the
 * native pasteboard takes part in Universal Clipboard (copy on the Mac, paste
 * on the iPad and back).
 */
import { callNative, isIpadApp } from './native';

export type SystemClip =
  | { kind: 'image'; data: ArrayBuffer; mimeType: string }
  | { kind: 'text'; text: string };

function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

async function blobToDataUrl(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:${blob.type || 'image/png'};base64,${btoa(binary)}`;
}

/** Parses the native plugin's answer ({ type, value }). Exported for tests. */
export function parseNativeClip(clip: { type?: string; value?: string } | null | undefined): SystemClip | null {
  if (!clip || typeof clip.value !== 'string' || clip.value === '') return null;
  const value = clip.value;
  const dataUrl = /^data:(image\/[^;,]+)[^,]*,(.*)$/s.exec(value);
  if (dataUrl) return { kind: 'image', data: base64ToArrayBuffer(dataUrl[2]), mimeType: dataUrl[1] };
  if (/^image\//.test(clip.type ?? '')) return { kind: 'image', data: base64ToArrayBuffer(value), mimeType: clip.type! };
  return { kind: 'text', text: value };
}

/** What the system clipboard holds now (image first), or null when empty / not readable. */
export async function readSystemClipboard(): Promise<SystemClip | null> {
  if (isIpadApp()) {
    const clip = await callNative<{ type?: string; value?: string }>('Clipboard', 'read').catch(() => null);
    return parseNativeClip(clip);
  }
  const api = typeof window !== 'undefined' ? window.electronAPI : undefined;
  if (api?.readClipboardImage) {
    try {
      const image = await api.readClipboardImage();
      if (image?.data && image.data.byteLength > 0) return { kind: 'image', data: image.data, mimeType: image.mimeType || 'image/png' };
    } catch {
      // fall through to the web clipboard
    }
  }
  const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
  if (clipboard?.read) {
    try {
      const items = await clipboard.read();
      for (const item of items) {
        const type = item.types.find((t) => t.startsWith('image/'));
        if (type) return { kind: 'image', data: await (await item.getType(type)).arrayBuffer(), mimeType: type };
      }
      for (const item of items) {
        if (item.types.includes('text/plain')) {
          const text = await (await item.getType('text/plain')).text();
          if (text) return { kind: 'text', text };
        }
      }
      return null;
    } catch {
      // permission denied or unsupported: try plain text
    }
  }
  if (clipboard?.readText) {
    try {
      const text = await clipboard.readText();
      return text ? { kind: 'text', text } : null;
    } catch {
      return null;
    }
  }
  return null;
}

/** Puts a PNG on the system clipboard. Best effort: false when the platform refused. */
export async function writeSystemClipboardImage(png: Blob): Promise<boolean> {
  try {
    if (isIpadApp()) {
      await callNative('Clipboard', 'write', { image: await blobToDataUrl(png) });
      return true;
    }
    const api = typeof window !== 'undefined' ? window.electronAPI : undefined;
    if (api?.writeClipboardImage) return await api.writeClipboardImage(await png.arrayBuffer());
    if (typeof navigator !== 'undefined' && navigator.clipboard?.write && typeof ClipboardItem !== 'undefined') {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
      return true;
    }
  } catch {
    // refused (no user gesture, permission): the in-app clipboard still works
  }
  return false;
}

/** Puts text on the system clipboard. Best effort. */
export async function writeSystemClipboardText(text: string): Promise<boolean> {
  try {
    if (isIpadApp()) {
      await callNative('Clipboard', 'write', { string: text });
      return true;
    }
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // refused
  }
  return false;
}

/** Pixel size of an encoded image, or null when it cannot be decoded. */
export async function imageSize(data: ArrayBuffer, mimeType: string): Promise<{ width: number; height: number } | null> {
  try {
    if (typeof createImageBitmap !== 'function') return null;
    const bitmap = await createImageBitmap(new Blob([data], { type: mimeType }));
    const size = { width: bitmap.width, height: bitmap.height };
    bitmap.close?.();
    return size;
  } catch {
    return null;
  }
}

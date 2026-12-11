import { describe, expect, it } from 'vitest';
import { parseNativeClip } from '../systemClipboard';

describe('parseNativeClip', () => {
  it('returns null for an empty clipboard', () => {
    expect(parseNativeClip(null)).toBeNull();
    expect(parseNativeClip({ type: 'text/plain', value: '' })).toBeNull();
  });

  it('reads text copied on the Mac', () => {
    expect(parseNativeClip({ type: 'text/plain', value: 'Merhaba\nDünya' })).toEqual({ kind: 'text', text: 'Merhaba\nDünya' });
  });

  it('reads an image sent as a data URL', () => {
    const clip = parseNativeClip({ type: 'image/png', value: 'data:image/png;base64,AQID' });
    expect(clip?.kind).toBe('image');
    if (clip?.kind !== 'image') return;
    expect(clip.mimeType).toBe('image/png');
    expect(Array.from(new Uint8Array(clip.data))).toEqual([1, 2, 3]);
  });

  it('reads an image sent as bare base64', () => {
    const clip = parseNativeClip({ type: 'image/jpeg', value: 'AQID' });
    expect(clip?.kind === 'image' && clip.mimeType).toBe('image/jpeg');
  });
});

import { describe, expect, it } from 'vitest';
import { recognizeShape } from '../shapeRecognizer';

// Deterministic "hand" jitter.
const jitter = (i: number, amount: number) => Math.sin(i * 12.9898) * amount;
const line = (n = 40) => Array.from({ length: n }, (_, i) => ({ x: 10 + i * 5 + jitter(i, 0.8), y: 20 + i * 2 + jitter(i + 7, 0.8) }));
const ellipse = (rx: number, ry: number, n = 80, close = 1.0) =>
  Array.from({ length: n + 1 }, (_, i) => {
    const t = (i / n) * Math.PI * 2 * close;
    return { x: 100 + Math.cos(t) * rx + jitter(i, 1.5), y: 100 + Math.sin(t) * ry + jitter(i + 3, 1.5) };
  });
const polyline = (corners: { x: number; y: number }[], perSide = 20) => {
  const out: { x: number; y: number }[] = [];
  for (let c = 0; c < corners.length; c++) {
    const a = corners[c];
    const b = corners[(c + 1) % corners.length];
    for (let i = 0; i < perSide; i++) {
      const t = i / perSide;
      out.push({ x: a.x + (b.x - a.x) * t + jitter(out.length, 1), y: a.y + (b.y - a.y) * t + jitter(out.length + 5, 1) });
    }
  }
  out.push({ ...corners[0] });
  return out;
};

describe('ink to shape & hold-to-shape', () => {
  it('recognises a straight line (including bowed hand-drawn lines with trailing hold jitter)', () => {
    expect(recognizeShape(line())?.kind).toBe('line');

    // Hand-drawn slightly bowed line + 12 stationary hold-dwell jitter points at the end
    const bowedWithHold = [
      ...Array.from({ length: 30 }, (_, i) => {
        const t = i / 29;
        return { x: 20 + t * 180, y: 50 + Math.sin(t * Math.PI) * 11 };
      }),
      ...Array.from({ length: 12 }, (_, i) => ({
        x: 200 + jitter(i, 2.5),
        y: 50 + jitter(i + 9, 2.5),
      })),
    ];
    const heldLine = recognizeShape(bowedWithHold, { fromHold: true });
    expect(heldLine?.kind).toBe('line');
  });

  it('recognises circles and ellipses (snapping near-circles cleanly)', () => {
    const circle = recognizeShape(ellipse(60, 56));
    expect(circle?.kind).toBe('ellipse');
    if (circle?.kind === 'ellipse') {
      expect(circle.width).toBeCloseTo(circle.height, 4);
    }
    expect(recognizeShape(ellipse(95, 40))).toMatchObject({ kind: 'ellipse' });
  });

  it('recognises axis-aligned and slightly tilted hand-drawn rectangles cleanly', () => {
    const shape = recognizeShape(polyline([{ x: 0, y: 0 }, { x: 150, y: 0 }, { x: 150, y: 90 }, { x: 0, y: 90 }]));
    expect(shape?.kind).toBe('rectangle');

    // Hand-drawn tilted box (~16° tilt on edges) still snaps to clean orthogonal rectangle
    const tiltedBox = recognizeShape(polyline([{ x: 0, y: 4 }, { x: 145, y: 22 }, { x: 140, y: 96 }, { x: 6, y: 82 }]));
    expect(tiltedBox?.kind).toBe('rectangle');
  });

  it('recognises upright triangles and diamonds as clean geometric shapes', () => {
    const triangle = recognizeShape(polyline([{ x: 0, y: 0 }, { x: 120, y: 0 }, { x: 60, y: 100 }]));
    expect(triangle?.kind).toBe('triangle');

    const diamond = recognizeShape(polyline([{ x: 60, y: 0 }, { x: 120, y: 60 }, { x: 60, y: 120 }, { x: 0, y: 60 }]));
    expect(diamond?.kind).toBe('diamond');

    // Right-angled triangle regularizes into a crisp 3-vertex polygon
    const rightTri = recognizeShape(polyline([{ x: 0, y: 0 }, { x: 120, y: 2 }, { x: 2, y: 95 }]));
    expect(rightTri?.kind).toBe('polygon');
    expect(rightTri?.kind === 'polygon' && rightTri.points).toHaveLength(3);
  });

  it('leaves handwriting, open curves and tiny marks as ink', () => {
    const scribble = Array.from({ length: 120 }, (_, i) => ({ x: i * 2, y: 50 + Math.sin(i / 3) * 20 + (i % 7) * 3 }));
    expect(recognizeShape(scribble)).toBeNull();
    const arc = ellipse(60, 60, 80, 0.5);
    expect(recognizeShape(arc)).toBeNull();
    expect(recognizeShape([{ x: 0, y: 0 }, { x: 3, y: 2 }])).toBeNull();
  });
});

/**
 * Ink to Shape & Hold-to-Shape recognizer.
 *
 * Recognises straight lines, circles/ellipses, axis-aligned rectangles/squares,
 * symmetric upright triangles, symmetric diamonds, and regularized polygons
 * while leaving handwriting, open curves, and scribbles untouched.
 */
import type { PdfPoint } from '../types/annotations';

export type RecognizedShape =
  | { kind: 'line'; start: PdfPoint; end: PdfPoint }
  | { kind: 'arrow'; start: PdfPoint; end: PdfPoint }
  | { kind: 'rectangle'; x: number; y: number; width: number; height: number }
  | { kind: 'ellipse'; x: number; y: number; width: number; height: number }
  | { kind: 'triangle'; x: number; y: number; width: number; height: number }
  | { kind: 'diamond'; x: number; y: number; width: number; height: number }
  | { kind: 'polygon'; points: PdfPoint[] };

export interface RecognizeShapeOptions {
  /** True when triggered by pausing at the end of a stroke (Hold-to-Shape). */
  fromHold?: boolean;
}

function dist(a: PdfPoint, b: PdfPoint): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function distToSegment(p: PdfPoint, a: PdfPoint, b: PdfPoint): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const l2 = dx * dx + dy * dy;
  if (l2 === 0) return dist(p, a);
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

/** Ramer–Douglas–Peucker simplification. */
function rdp(points: readonly PdfPoint[], epsilon: number): PdfPoint[] {
  if (points.length <= 2) return points.slice();
  let worst = 0;
  let index = 0;
  const a = points[0];
  const b = points[points.length - 1];
  for (let i = 1; i < points.length - 1; i++) {
    const d = distToSegment(points[i], a, b);
    if (d > worst) { worst = d; index = i; }
  }
  if (worst <= epsilon) return [a, b];
  const left = rdp(points.slice(0, index + 1), epsilon);
  const right = rdp(points.slice(index), epsilon);
  return [...left.slice(0, -1), ...right];
}

/** Collapse micro-corners produced when a hand-drawn corner is slightly rounded. */
function mergeCloseCorners(corners: PdfPoint[], minCornerDist: number): PdfPoint[] {
  if (corners.length <= 3) return corners;
  const merged: PdfPoint[] = [];
  for (const c of corners) {
    if (merged.length === 0) {
      merged.push({ ...c });
      continue;
    }
    const prev = merged[merged.length - 1];
    if (dist(prev, c) < minCornerDist) {
      prev.x = (prev.x + c.x) / 2;
      prev.y = (prev.y + c.y) / 2;
    } else {
      merged.push({ ...c });
    }
  }
  if (merged.length > 3 && dist(merged[0], merged[merged.length - 1]) < minCornerDist) {
    merged[0] = {
      x: (merged[0].x + merged[merged.length - 1].x) / 2,
      y: (merged[0].y + merged[merged.length - 1].y) / 2,
    };
    merged.pop();
  }
  return merged;
}

/** Strip stationary dwell jitter at the start and held endpoint of a stroke. */
function trimDwellCluster(points: readonly PdfPoint[]): PdfPoint[] {
  if (points.length <= 4) return points.slice();
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of points) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  const diag = Math.hypot(maxX - minX, maxY - minY);
  const clusterRadius = Math.max(1.5, Math.min(8, diag * 0.035));

  const last = points[points.length - 1];
  let endCut = points.length - 1;
  while (endCut > 2 && dist(points[endCut - 1], last) <= clusterRadius) {
    endCut--;
  }

  const first = points[0];
  let startCut = 0;
  while (startCut < endCut - 2 && dist(points[startCut + 1], first) <= clusterRadius * 0.6) {
    startCut++;
  }

  const out = points.slice(startCut, endCut + 1);
  out[0] = { x: first.x, y: first.y };
  out[out.length - 1] = { x: last.x, y: last.y };
  return out;
}

/** Snap near-cardinal (0°/90°) or 45° line angles cleanly. */
function snapLineEndpoint(start: PdfPoint, end: PdfPoint, fromHold: boolean): PdfPoint {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const len = Math.hypot(dx, dy);
  if (len < 6) return { ...end };

  const deg = (Math.atan2(dy, dx) * 180) / Math.PI;
  const cardinalTol = fromHold ? 5 : 3;
  if (Math.abs(deg) <= cardinalTol || Math.abs(Math.abs(deg) - 180) <= cardinalTol) {
    return { x: end.x, y: start.y };
  }
  if (Math.abs(Math.abs(deg) - 90) <= cardinalTol) {
    return { x: start.x, y: end.y };
  }
  if (fromHold && Math.abs(Math.abs(deg) - 45) <= 3 || (fromHold && Math.abs(Math.abs(deg) - 135) <= 3)) {
    const signX = dx >= 0 ? 1 : -1;
    const signY = dy >= 0 ? 1 : -1;
    const d = len * Math.SQRT1_2;
    return { x: start.x + signX * d, y: start.y + signY * d };
  }
  return { x: end.x, y: end.y };
}

/** Regularize a 3-vertex polygon (right triangles, downward triangles, etc.) so sides are crisp. */
function regularizeTriangleVertices(corners: PdfPoint[]): PdfPoint[] {
  const pts = corners.map((p) => ({ ...p }));
  const snapRad = (14 * Math.PI) / 180;

  // Snap any nearly-horizontal edge to exact horizontal, and nearly-vertical edge to exact vertical
  for (let i = 0; i < 3; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % 3];
    const c = pts[(i + 2) % 3];
    const angle = Math.abs(Math.atan2(b.y - a.y, b.x - a.x));
    if (angle <= snapRad || Math.abs(angle - Math.PI) <= snapRad) {
      const avgY = (a.y + b.y) / 2;
      a.y = avgY;
      b.y = avgY;
      // If roughly isosceles on this horizontal base, center the opposite apex cleanly
      const side1 = dist(a, c);
      const side2 = dist(b, c);
      if (Math.abs(side1 - side2) / Math.max(1, Math.max(side1, side2)) <= 0.24) {
        c.x = (a.x + b.x) / 2;
      }
    } else if (Math.abs(angle - Math.PI / 2) <= snapRad) {
      const avgX = (a.x + b.x) / 2;
      a.x = avgX;
      b.x = avgX;
    }
  }
  return pts;
}

export function recognizeShape(
  rawPoints: readonly PdfPoint[],
  options?: RecognizeShapeOptions,
): RecognizedShape | null {
  if (rawPoints.length < 5) return null;
  const fromHold = Boolean(options?.fromHold);
  const points = fromHold ? trimDwellCluster(rawPoints) : rawPoints;
  if (points.length < 3) return null;

  let length = 0;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
    if (i > 0) length += dist(points[i - 1], p);
  }
  const width = maxX - minX;
  const height = maxY - minY;
  const diag = Math.hypot(width, height);
  if (diag < 12) return null; // dots and punctuation

  const first = points[0];
  const last = points[points.length - 1];
  const gap = dist(first, last);
  const closed = gap <= Math.max(14, length * (fromHold ? 0.26 : 0.20));

  // ── Straight line ──────────────────────────────────────────────────────────
  if (!closed) {
    const minStraightRatio = fromHold ? 0.78 : 0.85;
    const maxBow = Math.max(fromHold ? 5 : 2.5, gap * (fromHold ? 0.105 : 0.065));
    if (gap / Math.max(1, length) >= minStraightRatio) {
      let deviation = 0;
      for (const p of points) {
        const d = distToSegment(p, first, last);
        if (d > deviation) deviation = d;
      }
      if (deviation <= maxBow) {
        const cleanStart = { x: first.x, y: first.y };
        const cleanEnd = snapLineEndpoint(cleanStart, last, fromHold);
        return { kind: 'line', start: cleanStart, end: cleanEnd };
      }
    }
    return recognizeArrow(points);
  }

  // ── Closed shape ───────────────────────────────────────────────────────────
  if (width < 8 || height < 8) return null; // thin scribble

  // Circle / ellipse: check normalized radial fit around bounding-box centre
  const cx = minX + width / 2;
  const cy = minY + height / 2;
  const rx = width / 2;
  const ry = height / 2;
  let sumR = 0;
  const radii = points.map((p) => {
    const r = Math.hypot((p.x - cx) / rx, (p.y - cy) / ry);
    sumR += r;
    return r;
  });
  const meanR = sumR / radii.length;
  const variance = radii.reduce((acc, r) => acc + (r - meanR) ** 2, 0) / radii.length;
  const spread = Math.sqrt(variance) / meanR;
  // A rectangle has spread ≈ 0.13 but sharp corners; an ellipse has smooth curvature and spread < 0.12
  // Check polygon corners first so sharp 3/4-corner drawings don't get misclassified, unless very round.
  const simplified = rdp(points, diag * 0.075);
  let corners = simplified.slice(0, -1); // last point duplicates the first
  corners = mergeCloseCorners(corners, diag * 0.11);

  if (meanR > 0.78 && meanR < 1.22 && spread < (corners.length >= 5 ? 0.16 : 0.095)) {
    // Snap near-circular ellipses to an exact geometric circle
    if (Math.abs(width - height) / Math.max(width, height) <= 0.16) {
      const diameter = (width + height) / 2;
      return {
        kind: 'ellipse',
        x: cx - diameter / 2,
        y: cy - diameter / 2,
        width: diameter,
        height: diameter,
      };
    }
    return { kind: 'ellipse', x: minX, y: minY, width, height };
  }

  if (corners.length < 3 || corners.length > 6) {
    // Fallback for slightly wobblier hand-drawn circles with 7+ RDP vertices
    if (meanR > 0.76 && meanR < 1.24 && spread < 0.18) {
      if (Math.abs(width - height) / Math.max(width, height) <= 0.16) {
        const diameter = (width + height) / 2;
        return {
          kind: 'ellipse',
          x: cx - diameter / 2,
          y: cy - diameter / 2,
          width: diameter,
          height: diameter,
        };
      }
      return { kind: 'ellipse', x: minX, y: minY, width, height };
    }
    return null;
  }

  // Verify points stay reasonably close to the polygon edges (rejects figure-8 / scribbles)
  const tolerance = Math.max(3, diag * (fromHold ? 0.095 : 0.075));
  for (const p of points) {
    let best = Infinity;
    for (let i = 0; i < corners.length; i++) {
      best = Math.min(best, distToSegment(p, corners[i], corners[(i + 1) % corners.length]));
    }
    if (best > tolerance) return null;
  }

  // ── 4 corners: crisp Rectangle / Square / Diamond ──────────────────────────
  if (corners.length === 4) {
    const rectMaxTilt = (25 * Math.PI) / 180;
    const isRect = corners.every((c, i) => {
      const next = corners[(i + 1) % 4];
      const angle = Math.abs(Math.atan2(next.y - c.y, next.x - c.x));
      const off = Math.min(angle, Math.abs(angle - Math.PI / 2), Math.abs(angle - Math.PI));
      return off <= rectMaxTilt;
    });
    if (isRect) {
      // Snap nearly-equal sides to an exact square
      if (Math.abs(width - height) / Math.max(width, height) <= 0.12) {
        const side = (width + height) / 2;
        return {
          kind: 'rectangle',
          x: cx - side / 2,
          y: cy - side / 2,
          width: side,
          height: side,
        };
      }
      return { kind: 'rectangle', x: minX, y: minY, width, height };
    }

    // Check symmetric diamond (corners near top/right/bottom/left midpoints or ~45° edges)
    const mids: PdfPoint[] = [
      { x: cx, y: maxY },
      { x: maxX, y: cy },
      { x: cx, y: minY },
      { x: minX, y: cy },
    ];
    const midTol = diag * 0.22;
    const matchesAllMids = mids.every((m) => corners.some((c) => dist(c, m) <= midTol));
    if (matchesAllMids) {
      return { kind: 'diamond', x: minX, y: minY, width, height };
    }
  }

  // ── 3 corners: crisp upright Triangle or regularized Triangle polygon ──────
  if (corners.length === 3) {
    const clean3 = regularizeTriangleVertices(corners);
    // Check if upright symmetric triangle (horizontal bottom base near minY, apex near maxY)
    const sortedByY = [...clean3].sort((a, b) => a.y - b.y);
    const baseA = sortedByY[0];
    const baseB = sortedByY[1];
    const apex = sortedByY[2];
    const baseTilt = Math.abs(baseA.y - baseB.y);
    const apexCentered = Math.abs(apex.x - cx) <= width * 0.25;
    if (baseTilt <= height * 0.14 && apex.y - Math.max(baseA.y, baseB.y) >= height * 0.65 && apexCentered) {
      return { kind: 'triangle', x: minX, y: minY, width, height };
    }
    return { kind: 'polygon', points: clean3 };
  }

  return { kind: 'polygon', points: corners };
}

/**
 * An arrow drawn in one stroke: a straight shaft to the tip (the point
 * farthest from the start), then a short head drawn back from the tip.
 */
function recognizeArrow(points: readonly PdfPoint[]): RecognizedShape | null {
  const first = points[0];
  let tipIndex = 0;
  let far = 0;
  points.forEach((p, i) => {
    const d = dist(first, p);
    if (d > far) { far = d; tipIndex = i; }
  });
  const tip = points[tipIndex];
  if (far < 20 || tipIndex < 2 || tipIndex >= points.length - 2) return null;

  // The shaft must be straight.
  const shaft = points.slice(0, tipIndex + 1);
  const deviation = Math.max(...shaft.map((p) => distToSegment(p, first, tip)));
  if (deviation > Math.max(2, far * 0.06)) return null;

  // The head: short compared to the shaft, and pointing back from the tip.
  const dir = { x: (tip.x - first.x) / far, y: (tip.y - first.y) / far };
  let headLength = 0;
  let back = 0;
  for (let i = tipIndex + 1; i < points.length; i++) {
    headLength += dist(points[i - 1], points[i]);
    back = Math.max(back, (tip.x - points[i].x) * dir.x + (tip.y - points[i].y) * dir.y);
  }
  if (headLength < far * 0.08 || headLength > far * 0.9) return null;
  if (back < Math.max(3, far * 0.04)) return null;
  return { kind: 'arrow', start: { ...first }, end: { ...tip } };
}

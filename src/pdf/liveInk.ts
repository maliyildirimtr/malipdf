/**
 * Incremental ("wet / dry") geometry for the stroke being drawn.
 *
 * The committed stroke is drawn by inkGeometry (penShape / uniformStrokeOutline
 * after stabilizePoints). Re-running those over the whole stroke on every
 * pointer event costs O(n) per frame, O(n²) per stroke: a long Apple Pencil
 * line rebuilds and fills a path of tens of thousands of commands every frame.
 *
 * LiveInkBuilder produces exactly the same outline, split in two parts:
 *  - dry: pieces that can no longer change (later points do not affect them).
 *    They are drawn once onto a canvas that is never cleared during the stroke.
 *  - wet: the short tail near the pen (last points, stabilizer catch-up and
 *    the predicted points). It is redrawn on every event.
 * Every stage below mirrors its full-stroke counterpart in inkGeometry.ts
 * operation for operation, so dry + wet === the full outline (see
 * liveInk.test.ts) and the stroke does not change at pen-up.
 *
 * Opacity is not applied here: both layers are drawn opaque and the caller
 * applies the stroke's opacity to the group, so overlapping pieces never
 * darken (same look as one ctx.fill of the full outline).
 */
import type { InputPoint } from '../types/annotations';
import {
  STABILIZER_STREAMLINE,
  circlePath,
  hasRealPressure,
  mid,
  pressureWidth,
  pushCapsuleTrapezoid,
  quadToCubic,
  type InkStabilizer,
  type PathCommand,
} from './inkGeometry';

type XY = { x: number; y: number };

export interface LiveInkStyle {
  kind: 'pen' | 'highlighter';
  /** Line width in the coordinate space of the points (screen px). */
  width: number;
  smooth: boolean;
  /** The pen's pressure option (used only when the input has real pressure). */
  pressure: boolean;
  stabilizer?: InkStabilizer;
  /** Nib style of the pen (fountain / pencil / marker); absent = ballpoint. */
  nib?: NibStyle;
}

export type NibStyle = 'fountain' | 'pencil' | 'marker';

export interface LiveInkFrame {
  /** 'fill' → fill the commands; 'stroke' → stroke them with style.width, round caps/joins. */
  mode: 'fill' | 'stroke';
  /** The dry layer must be cleared before drawing `dry` (first frame or geometry mode change). */
  reset: boolean;
  /** New permanent pieces (append to the dry layer). */
  dry: PathCommand[];
  /** The whole provisional tail (replaces the previous wet layer). */
  wet: PathCommand[];
}

type GeometryKind = 'pressure' | 'uniform' | 'center' | 'highlight' | 'nib' | 'nibFlat';

// ─── Streaming stages (each mirrors a loop in inkGeometry.ts) ────────────────

/** Mirrors sampleSmoothed(): quadratic midpoint curve, curvature-adaptive subdivision. */
class SmoothSampler {
  private count = 0;
  private a: InputPoint | null = null;
  private b: InputPoint | null = null;
  private from: InputPoint | null = null;
  constructor(private readonly smooth: boolean, private readonly step = 1.2) {}

  clone(): SmoothSampler {
    const c = new SmoothSampler(this.smooth, this.step);
    c.count = this.count; c.a = this.a; c.b = this.b; c.from = this.from;
    return c;
  }

  push(q: InputPoint, out: (p: InputPoint) => void): void {
    if (!this.smooth) { out(q); return; }
    this.count++;
    if (this.count === 1) { this.a = q; return; }
    if (this.count === 2) { this.b = q; return; }
    const a = this.a!;
    const control = this.b!;
    if (this.count === 3) {
      out(a);
      this.from = { ...mid(a, control), pressure: (a.pressure + control.pressure) / 2, timestamp: 0 };
      out(this.from);
    }
    const from = this.from!;
    const to: InputPoint = { ...mid(control, q), pressure: (control.pressure + q.pressure) / 2, timestamp: 0 };
    const dx1 = control.x - from.x, dy1 = control.y - from.y;
    const dx2 = to.x - control.x, dy2 = to.y - control.y;
    const l1 = Math.hypot(dx1, dy1);
    const l2 = Math.hypot(dx2, dy2);
    const length = l1 + l2;
    let angleSteps = 1;
    if (l1 > 1e-4 && l2 > 1e-4) {
      const cosA = Math.max(-1, Math.min(1, (dx1 * dx2 + dy1 * dy2) / (l1 * l2)));
      const turnAngle = Math.acos(cosA);
      angleSteps = Math.ceil(turnAngle / 0.16);
    }
    const lenSteps = Math.ceil(length / this.step);
    const steps = Math.max(1, Math.min(18, Math.max(lenSteps, angleSteps)));
    for (let s = 1; s <= steps; s++) {
      const t = s / steps;
      const ka = (1 - t) * (1 - t);
      const kb = 2 * (1 - t) * t;
      const kc = t * t;
      out({
        x: ka * from.x + kb * control.x + kc * to.x,
        y: ka * from.y + kb * control.y + kc * to.y,
        pressure: ka * from.pressure + kb * control.pressure + kc * to.pressure,
        timestamp: 0,
      });
    }
    this.from = to;
    this.a = control;
    this.b = q;
  }

  finish(out: (p: InputPoint) => void): void {
    if (!this.smooth) return;
    if (this.count === 1) out(this.a!);
    else if (this.count === 2) { out(this.a!); out(this.b!); }
    else if (this.count >= 3) out(this.b!);
  }
}

/**
 * Mirrors buildCapsuleOutline() fed by the 1e-6 duplicate filter and the
 * radius smoothing of pressureOutline() / uniformStrokeOutline().
 * A piece is emitted only once the radius it uses can no longer change.
 */
class CapsuleStream {
  // duplicate filter (compares with the previous unfiltered sample)
  private prevRaw: XY | null = null;
  // radius smoothing
  private r = 0;
  private started = false;
  // de-jitter + pieces
  private pending: { p: XY; r: number } | null = null; // last sample (isLast is unknown yet)
  private kept = 0;
  private last: XY | null = null;   // last kept point
  private lastR = 0;
  private prevKept: XY | null = null;
  private prevKeptR = 0;

  constructor(
    /** true → radius follows pressure (pressureOutline); false → constantR (uniformStrokeOutline). */
    private readonly pressure: boolean,
    private readonly constantR: number,
    private readonly baseWidth: number,
    private readonly roundEndCaps: boolean,
    /** Nib pens: the radius comes from this model instead (see NibRadius). */
    private readonly nib: NibRadius | null = null,
  ) {}

  clone(): CapsuleStream {
    const c = new CapsuleStream(this.pressure, this.constantR, this.baseWidth, this.roundEndCaps, this.nib?.clone() ?? null);
    c.prevRaw = this.prevRaw; c.r = this.r; c.started = this.started; c.pending = this.pending;
    c.kept = this.kept; c.last = this.last; c.lastR = this.lastR; c.prevKept = this.prevKept; c.prevKeptR = this.prevKeptR;
    return c;
  }

  push(p: InputPoint, out: PathCommand[]): void {
    const prevRaw = this.prevRaw;
    this.prevRaw = p;
    if (prevRaw && !(Math.hypot(p.x - prevRaw.x, p.y - prevRaw.y) > 1e-6)) return;
    let radius: number;
    if (this.nib) {
      radius = this.nib.radius(p);
    } else if (this.pressure) {
      if (!this.started) this.r = pressureWidth(this.baseWidth, p.pressure) / 2;
      this.r = this.r * 0.6 + (pressureWidth(this.baseWidth, p.pressure) / 2) * 0.4;
      radius = Math.max(this.r, this.baseWidth * 0.05);
    } else {
      radius = this.constantR;
    }
    this.started = true;
    if (this.pending) this.consider(this.pending.p, this.pending.r, false, out);
    this.pending = { p, r: radius };
  }

  private consider(curr: XY, r: number, isLast: boolean, out: PathCommand[]): void {
    if (this.kept === 0) {
      this.keep(curr, r, out);
      return;
    }
    const prev = this.last!;
    const dist = Math.hypot(curr.x - prev.x, curr.y - prev.y);
    const rMin = Math.min(this.lastR, r);
    const minStep = Math.max(0.05, rMin * 0.12);
    if (dist >= minStep || (isLast && dist > 1e-4)) {
      this.keep(curr, r, out);
    } else if (isLast) {
      this.lastR = Math.max(this.lastR, r);
    }
  }

  private keep(p: XY, r: number, out: PathCommand[]): void {
    // The previous kept point's radius is final now: emit what uses it.
    if (this.kept === 1 && this.roundEndCaps) pushCircle(out, this.last!, this.lastR);
    if (this.kept >= 2) {
      pushCapsuleTrapezoid(out, this.prevKept!, this.last!, this.prevKeptR, this.lastR);
      pushCircle(out, this.last!, this.lastR);
    }
    this.prevKept = this.last;
    this.prevKeptR = this.lastR;
    this.last = p;
    this.lastR = r;
    this.kept++;
  }

  finish(out: PathCommand[]): void {
    if (this.pending) {
      // buildCapsuleOutline: a single sample is a circle with its own radius.
      if (this.kept === 0) {
        pushCircle(out, this.pending.p, this.pending.r);
        return;
      }
      this.consider(this.pending.p, this.pending.r, true, out);
    }
    if (this.kept === 1) {
      pushCircle(out, this.last!, this.lastR);
    } else if (this.kept >= 2) {
      pushCapsuleTrapezoid(out, this.prevKept!, this.last!, this.prevKeptR, this.lastR);
      if (this.roundEndCaps) pushCircle(out, this.last!, this.lastR);
    }
  }
}

/** Mirrors centerlinePath(); every piece starts with a moveTo so it can be stroked on its own. */
class CenterlineStream {
  private count = 0;
  private a: XY | null = null;
  private b: XY | null = null;
  private current: XY | null = null;
  constructor(private readonly smooth: boolean) {}

  clone(): CenterlineStream {
    const c = new CenterlineStream(this.smooth);
    c.count = this.count; c.a = this.a; c.b = this.b; c.current = this.current;
    return c;
  }

  private lineTo(p: XY, out: PathCommand[]) {
    out.push({ op: 'M', x: this.current!.x, y: this.current!.y }, { op: 'L', x: p.x, y: p.y });
    this.current = p;
  }

  push(q: XY, out: PathCommand[]): void {
    this.count++;
    if (!this.smooth) {
      // Lines: the first point may still turn out to be a single dot (moveTo only).
      if (this.count === 1) { this.a = q; this.current = q; return; }
      this.lineTo(q, out);
      return;
    }
    if (this.count === 1) { this.a = q; return; }
    if (this.count === 2) { this.b = q; return; }
    const control = this.b!;
    if (this.count === 3) {
      this.current = this.a;
      this.lineTo(mid(this.a!, control), out);
    }
    const next = mid(control, q);
    out.push({ op: 'M', x: this.current!.x, y: this.current!.y }, quadToCubic(this.current!, control, next));
    this.current = next;
    this.a = control;
    this.b = q;
  }

  finish(out: PathCommand[]): void {
    if (!this.smooth) {
      if (this.count === 1) out.push({ op: 'M', x: this.a!.x, y: this.a!.y });
      return;
    }
    if (this.count === 1) {
      out.push({ op: 'M', x: this.a!.x, y: this.a!.y });
    } else if (this.count === 2) {
      out.push({ op: 'M', x: this.a!.x, y: this.a!.y }, { op: 'L', x: this.b!.x, y: this.b!.y });
    } else if (this.count >= 3) {
      this.lineTo(this.b!, out);
    }
  }
}

/**
 * Nib pens, stage 1 (before smoothing): turns pressure, speed and tilt into a
 * width factor, carried in the `pressure` field. Smoothing is by distance, not
 * by sample count, so a dense live stroke and the simplified saved stroke get
 * the same widths; speed is measured in line widths per ms, so the result does
 * not depend on zoom (screen px live, PDF points when saved).
 */
class NibInput {
  private prev: InputPoint | null = null;
  private pressure = 0.5;
  private speed = 0;
  constructor(private readonly nib: NibStyle, private readonly width: number, private readonly usePressure: boolean) {}

  clone(): NibInput {
    const c = new NibInput(this.nib, this.width, this.usePressure);
    c.prev = this.prev; c.pressure = this.pressure; c.speed = this.speed;
    return c;
  }

  map(p: InputPoint): InputPoint {
    const raw = this.usePressure && Number.isFinite(p.pressure) ? Math.max(0, Math.min(1, p.pressure)) : 0.5;
    const prev = this.prev;
    if (!prev) {
      this.pressure = raw;
    } else {
      const ds = Math.hypot(p.x - prev.x, p.y - prev.y);
      const k = 1 - Math.exp(-ds / Math.max(1e-6, this.width * 0.9));
      this.pressure += (raw - this.pressure) * k;
      const dt = p.timestamp - prev.timestamp;
      if (dt > 0 && dt < 200) {
        const v = ds / dt / Math.max(1e-6, this.width);
        this.speed += (v - this.speed) * (1 - Math.exp(-ds / Math.max(1e-6, this.width * 2)));
      }
    }
    this.prev = p;
    const tilt = Number.isFinite(p.tilt) ? Math.max(0, Math.min(1, p.tilt!)) : 0;
    const pr = this.pressure;
    let factor: number;
    if (this.nib === 'fountain') {
      // Firmer = wider; a little thinner when fast (never fatter at slow turns than 10%).
      const speedFactor = Math.max(0.72, Math.min(1.1, 1.1 - this.speed * 0.9));
      factor = (0.4 + 1.2 * pr) * speedFactor * (1 + tilt * 0.5);
    } else if (this.nib === 'pencil') {
      factor = (0.55 + 0.7 * pr) * (1 + tilt * 2.2);
    } else {
      factor = 1 + tilt * 1.2;
    }
    return { x: p.x, y: p.y, pressure: factor, timestamp: p.timestamp };
  }
}

/** Largest change of the radius per unit of length: keeps every capsule joint smooth (no beads). */
const NIB_MAX_SLOPE = 0.22;

/**
 * Nib pens, stage 2 (after smoothing): radius of each sample. The fountain
 * pen starts with a short taper; the radius may only change slowly along the
 * line, so a pressure spike or a slow turn can never leave a blob or a bead.
 */
class NibRadius {
  private last: XY | null = null;
  private along = 0;
  private r = 0;
  constructor(private readonly nib: NibStyle, private readonly width: number) {}

  clone(): NibRadius {
    const c = new NibRadius(this.nib, this.width);
    c.last = this.last; c.along = this.along; c.r = this.r;
    return c;
  }

  radius(p: InputPoint): number {
    const half = this.width / 2;
    const ds = this.last ? Math.hypot(p.x - this.last.x, p.y - this.last.y) : 0;
    this.along += ds;
    this.last = p;
    const factor = Number.isFinite(p.pressure) ? p.pressure : 1;
    let target = half * factor;
    if (this.nib === 'fountain') target *= Math.min(1, 0.4 + 0.6 * this.along / Math.max(1e-6, this.width * 2.5));
    target = Math.max(target, this.width * 0.06);
    if (ds === 0 && this.r === 0) this.r = target;
    else {
      const step = NIB_MAX_SLOPE * ds;
      this.r = Math.max(this.r - step, Math.min(this.r + step, target));
    }
    return this.r;
  }
}

function pushCircle(out: PathCommand[], p: XY, r: number) {
  for (const c of circlePath(p.x, p.y, r)) out.push(c);
}

/** Sampler + capsule outline, or the centre line. */
class Pipeline {
  constructor(
    private readonly sampler: SmoothSampler | null,
    private readonly capsule: CapsuleStream | null,
    private readonly center: CenterlineStream | null,
    private readonly nibInput: NibInput | null = null,
  ) {}

  static create(kind: GeometryKind, style: LiveInkStyle): Pipeline {
    if (kind === 'center') return new Pipeline(null, null, new CenterlineStream(style.smooth));
    if (kind === 'nib' || kind === 'nibFlat') {
      const nib = style.nib ?? 'marker';
      return new Pipeline(
        new SmoothSampler(style.smooth, Math.max(1e-3, style.width * 0.28)),
        new CapsuleStream(false, 0, style.width, true, new NibRadius(nib, style.width)),
        null,
        new NibInput(nib, style.width, kind === 'nib'),
      );
    }
    if (kind === 'highlight') {
      return new Pipeline(new SmoothSampler(true), new CapsuleStream(false, Math.max(0.25, style.width / 2), style.width, false), null);
    }
    if (kind === 'uniform') {
      return new Pipeline(new SmoothSampler(style.smooth), new CapsuleStream(false, Math.max(0.25, style.width / 2), style.width, true), null);
    }
    return new Pipeline(new SmoothSampler(style.smooth), new CapsuleStream(true, 0, style.width, true), null);
  }

  clone(): Pipeline {
    return new Pipeline(this.sampler?.clone() ?? null, this.capsule?.clone() ?? null, this.center?.clone() ?? null, this.nibInput?.clone() ?? null);
  }

  push(q: InputPoint, out: PathCommand[]): void {
    if (this.center) { this.center.push(q, out); return; }
    if (this.nibInput) q = this.nibInput.map(q);
    this.sampler!.push(q, (s) => this.capsule!.push(s, out));
  }

  finish(out: PathCommand[]): void {
    if (this.center) { this.center.finish(out); return; }
    this.sampler!.finish((s) => this.capsule!.push(s, out));
    this.capsule!.finish(out);
  }
}

// ─── Builder ─────────────────────────────────────────────────────────────────

/** Width (screen px) from which a uniform pen stroke is filled as capsules (annotationRenderer). */
export const UNIFORM_FILL_MIN_WIDTH = 3.5;

export class LiveInkBuilder {
  private kind: GeometryKind | null = null;
  private pipeline: Pipeline | null = null;
  /** Stabilizer EMA of the input points (x, y only; index 0 is the first point). */
  private ema: XY[] = [];
  /** Stabilized points already fed to the pipeline. */
  private fed = 0;
  private readonly streamline: number;

  constructor(private readonly style: LiveInkStyle) {
    this.streamline = style.kind === 'pen' ? (STABILIZER_STREAMLINE[style.stabilizer ?? 'off'] ?? 0) : 0;
  }

  /**
   * `points`: the stroke so far (append-only between calls).
   * `predicted`: predicted points after it (drawn, never kept).
   */
  update(points: readonly InputPoint[], predicted: readonly InputPoint[] = []): LiveInkFrame {
    const style = this.style;
    const total = points.length + predicted.length;

    let kind: GeometryKind;
    if (style.kind === 'highlighter') kind = 'highlight';
    else if (style.nib) kind = style.pressure && hasRealPressure(points) ? 'nib' : 'nibFlat';
    else if (style.pressure && hasRealPressure(points)) kind = 'pressure';
    else kind = style.width >= UNIFORM_FILL_MIN_WIDTH ? 'uniform' : 'center';
    const mode = kind === 'center' ? 'stroke' : 'fill';

    let reset = false;
    if (kind !== this.kind) {
      this.kind = kind;
      this.pipeline = Pipeline.create(kind, style);
      this.fed = 0;
      reset = true;
    }
    const dry: PathCommand[] = [];
    const wet: PathCommand[] = [];
    if (total === 0 || (style.kind === 'highlighter' && total < 2)) return { mode, reset, dry, wet };
    if (style.kind === 'pen' && !style.nib && total === 1) {
      // penShape: a single point is a dot of the nominal width.
      const p = points[0] ?? predicted[0];
      return { mode: 'fill', reset, dry, wet: circlePath(p.x, p.y, style.width / 2) };
    }

    const input = (p: InputPoint): InputPoint => (kind === 'uniform' || kind === 'highlight' ? { x: p.x, y: p.y, pressure: 0.5, timestamp: 0 } : p);

    // ── Stabilizer (mirrors stabilizePoints) ──
    const s = this.streamline;
    const t = 0.15 + (1 - s) * 0.85;
    for (let i = this.ema.length; i < points.length; i++) {
      if (i === 0) { this.ema.push({ x: points[0].x, y: points[0].y }); continue; }
      const prev = this.ema[i - 1];
      const p = points[i];
      this.ema.push({ x: prev.x + (p.x - prev.x) * t, y: prev.y + (p.y - prev.y) * t });
    }
    // Stabilized points that later input can no longer change.
    const P = points.length;
    const stable = s > 0 ? (P >= 4 ? P - 2 : 0) : P;
    const w = 0.14 + s * 0.12;
    const center = 1 - 2 * w;
    const pipeline = this.pipeline!;
    for (let j = this.fed; j < stable; j++) {
      let q: InputPoint;
      if (s <= 0 || j === 0) q = points[j];
      else {
        const p0 = this.ema[j - 1], p1 = this.ema[j], p2 = this.ema[j + 1];
        q = { ...points[j], x: p0.x * w + p1.x * center + p2.x * w, y: p0.y * w + p1.y * center + p2.y * w };
      }
      pipeline.push(input(q), dry);
    }
    this.fed = Math.max(this.fed, stable);

    // ── Wet tail ──
    const tail = pipeline.clone();
    for (const q of this.stabilizedTail(points, predicted, stable)) tail.push(input(q), wet);
    tail.finish(wet);
    return { mode, reset, dry, wet };
  }

  /** Stabilized points from index `from` to the end of points + predicted. */
  private stabilizedTail(points: readonly InputPoint[], predicted: readonly InputPoint[], from: number): InputPoint[] {
    const P = points.length;
    const N = P + predicted.length;
    const raw = (i: number) => (i < P ? points[i] : predicted[i - P]);
    const s = this.streamline;
    if (s <= 0 || N < 3) {
      const out: InputPoint[] = [];
      for (let i = from; i < N; i++) out.push(raw(i));
      return out;
    }
    const t = 0.15 + (1 - s) * 0.85;
    // EMA values for predicted points continue the chain of the real ones.
    const emaAt: XY[] = [];
    const ema = (i: number): XY => {
      if (i < P) return this.ema[i];
      const k = i - P;
      if (emaAt[k]) return emaAt[k];
      const prev = ema(i - 1);
      const p = raw(i);
      return (emaAt[k] = { x: prev.x + (p.x - prev.x) * t, y: prev.y + (p.y - prev.y) * t });
    };
    // out = [raw0, ema1 … ema(N-2), catch-up…, raw(N-1)] from index lo.
    const lo = Math.max(0, from - 1);
    const win: InputPoint[] = [];
    for (let j = lo; j <= N - 2; j++) win.push(j === 0 ? raw(0) : { ...raw(j), ...ema(j) });
    const last = raw(N - 1);
    const prev = ema(N - 2);
    const gap = Math.hypot(last.x - prev.x, last.y - prev.y);
    if (gap > 0.5) {
      const prev2 = N - 3 === 0 ? raw(0) : ema(N - 3);
      const ctrlX = prev.x + (prev.x - prev2.x) * 0.45;
      const ctrlY = prev.y + (prev.y - prev2.y) * 0.45;
      const steps = Math.min(8, Math.ceil(gap / 2));
      for (let k = 1; k < steps; k++) {
        const u = k / steps;
        const a = (1 - u) * (1 - u);
        const b = 2 * (1 - u) * u;
        const c = u * u;
        win.push({ ...last, x: a * prev.x + b * ctrlX + c * last.x, y: a * prev.y + b * ctrlY + c * last.y });
      }
    }
    win.push(last);
    const L = lo + win.length;
    const at = (j: number) => win[j - lo];
    const out: InputPoint[] = [];
    if (L < 4) {
      for (let j = from; j < L; j++) out.push(at(j));
      return out;
    }
    const w = 0.14 + s * 0.12;
    const center = 1 - 2 * w;
    for (let j = from; j < L; j++) {
      if (j === 0 || j === L - 1) { out.push(at(j)); continue; }
      const p0 = at(j - 1), p1 = at(j), p2 = at(j + 1);
      out.push({ ...p1, x: p0.x * w + p1.x * center + p2.x * w, y: p0.y * w + p1.y * center + p2.y * w });
    }
    return out;
  }
}

/**
 * Returns a hardware-accelerated anti-aliased 2D context by default.
 * Note: WebKit's `desynchronized: true` front-buffer path disables MSAA,
 * causing stair-stepped/pixelated ink edges while drawing that only sharpen
 * after a later repaint; therefore `desynchronized` is opt-in ("on") only.
 */
export function lowLatencyContext(canvas: HTMLCanvasElement): CanvasRenderingContext2D | null {
  let optInLowLatency = false;
  try {
    optInLowLatency = globalThis.localStorage?.getItem('malipdf.ink.lowLatency') === 'on';
  } catch {
    // storage blocked: keep anti-aliased default
  }
  if (optInLowLatency) {
    try {
      const ctx = canvas.getContext('2d', { desynchronized: true }) as CanvasRenderingContext2D | null;
      if (ctx) return ctx;
    } catch {
      // unsupported option: fall through
    }
  }
  return canvas.getContext('2d');
}

/** Whether a context actually runs desynchronized (front-buffer / low-latency). */
export function isDesynchronized(ctx: CanvasRenderingContext2D): boolean {
  try {
    return (ctx.getContextAttributes?.() as { desynchronized?: boolean } | undefined)?.desynchronized === true;
  } catch {
    return false;
  }
}

/**
 * Whole-stroke outline of a nib pen (fountain / pencil / marker). It runs the
 * very pipeline the live stroke uses, so what you see while writing is what
 * stays on the page. Works in any uniform scale (PDF points or screen px).
 */
export function nibShape(points: readonly InputPoint[], width: number, smooth: boolean, usePressure: boolean, nib: NibStyle): PathCommand[] {
  if (points.length === 0) return [];
  const kind: GeometryKind = usePressure && hasRealPressure(points) ? 'nib' : 'nibFlat';
  const pipeline = Pipeline.create(kind, { kind: 'pen', width, smooth, pressure: usePressure, nib });
  const out: PathCommand[] = [];
  for (const p of points) pipeline.push(p, out);
  pipeline.finish(out);
  return out;
}

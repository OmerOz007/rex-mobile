export type TrackPointAction = 'ignore' | 'pending' | 'native' | 'active' | 'cancel';

export interface TrackPointSnapshot {
  active: boolean;
  anchorX: number;
  anchorY: number;
  currentX: number;
  currentY: number;
  dx: number;
  dy: number;
  deflection: number;
}

export interface TrackPointEndResult {
  wasDrag: boolean;
}

export interface AlternateWheelStep {
  deltaY: -1 | 1;
  count: number;
}

export interface CellCoord {
  x: number;
  y: number;
}

export interface RectLike {
  left: number;
  top: number;
  width: number;
  height: number;
}

export type CanNativePan = (totalDx: number, totalDy: number) => boolean;

export const TRACKPOINT_SLOP_PX = 8;
export const TRACKPOINT_DEAD_ZONE_PX = 6;
export const TRACKPOINT_MAX_DEFLECTION_PX = 126;
export const TRACKPOINT_MAX_DT_SEC = 0.05;
export const TRACKPOINT_MAX_WHEEL_PER_FRAME = 8;
export const TRACKPOINT_CURVE_EXPONENT = 2.2;

export const TRACKPOINT_PRECISION_END_PX = 12;
export const TRACKPOINT_BOOST_FULL_PX = 40;
export const TRACKPOINT_SPEED_MULTIPLIER = 10;

export const TRACKPOINT_ACCEL_DELAY_SEC = 0.35;
export const TRACKPOINT_ACCEL_RAMP_SEC = 2.0;
export const TRACKPOINT_ACCEL_MAX_MULTIPLIER = 2;
export const TRACKPOINT_EASE_BACK_RATIO = 0.65;
export const TRACKPOINT_EASE_BACK_MIN_DROP_PX = 16;

export const PRIMARY_MIN_ROWS_PER_SEC = 1.5;
export const PRIMARY_BASE_MAX_ROWS_PER_SEC = 90;
export const PRIMARY_MAX_ROWS_PER_SEC = PRIMARY_BASE_MAX_ROWS_PER_SEC * TRACKPOINT_SPEED_MULTIPLIER;

export const ALTERNATE_MIN_TICKS_PER_SEC = 2;
export const ALTERNATE_BASE_MAX_TICKS_PER_SEC = 24;
export const ALTERNATE_MAX_TICKS_PER_SEC =
  ALTERNATE_BASE_MAX_TICKS_PER_SEC * TRACKPOINT_SPEED_MULTIPLIER;

const DEFAULT_BOTTOM_TOLERANCE_PX = 4;
const MAX_ANCHOR_SHIFT_SEARCH = 256;

export function isAtBottom(
  scrollTop: number,
  scrollHeight: number,
  clientHeight: number,
  tolerance = DEFAULT_BOTTOM_TOLERANCE_PX,
): boolean {
  const maxScrollTop = Math.max(0, scrollHeight - clientHeight);
  return maxScrollTop <= 2 || scrollTop >= maxScrollTop - tolerance;
}

export function shouldKeepBottomOnResize(
  followBottom: boolean,
  prevClientHeight: number,
  nextClientHeight: number,
): boolean {
  return followBottom && prevClientHeight > 0 && nextClientHeight < prevClientHeight;
}

export function computeHistoryShiftPx(
  savedScrollTop: number,
  rowHeight: number,
  prevLines: readonly string[],
  nextLines: readonly string[],
): number {
  if (rowHeight <= 0 || prevLines.length === 0 || nextLines.length === 0) {
    return 0;
  }

  const anchorRow = Math.max(
    0,
    Math.min(prevLines.length - 1, Math.floor(savedScrollTop / rowHeight)),
  );
  const anchorText = prevLines[anchorRow];

  if (anchorRow < nextLines.length && nextLines[anchorRow] === anchorText) {
    return 0;
  }

  const hasNeighbor = anchorRow + 1 < prevLines.length;
  const neighborText = hasNeighbor ? prevLines[anchorRow + 1] : null;
  const searchStart = Math.min(anchorRow - 1, nextLines.length - 1);
  const searchMin = Math.max(0, anchorRow - MAX_ANCHOR_SHIFT_SEARCH);

  let singleFallback = -1;
  for (let i = searchStart; i >= searchMin; i--) {
    if (nextLines[i] !== anchorText) continue;
    if (hasNeighbor && i + 1 < nextLines.length && nextLines[i + 1] === neighborText) {
      return (i - anchorRow) * rowHeight;
    }
    if (singleFallback === -1) {
      singleFallback = i;
    }
  }

  if (singleFallback !== -1) {
    return (singleFallback - anchorRow) * rowHeight;
  }

  return 0;
}

export interface ScrollUpdateInput {
  wasAtBottom: boolean;
  wasAlternate: boolean;
  isAlternate: boolean;
  hasRendered: boolean;
  explicitBottomSnap: boolean;
  touchActive: boolean;
  savedScrollTop: number;
  liveScrollTop: number;
  nextScrollHeight: number;
  clientHeight: number;
  rowHeight: number;
  prevLines: readonly string[];
  nextLines: readonly string[];
}

/**
 * Returns the new scrollTop to write after a snapshot update, or null when the
 * browser's live scrollTop must be left untouched (preserving native momentum and active drag).
 */
export function computeScrollUpdate(input: ScrollUpdateInput): number | null {
  if (input.isAlternate) {
    if (!input.wasAlternate && input.liveScrollTop !== 0) {
      return 0;
    }
    return null;
  }

  if (!input.hasRendered || input.wasAlternate || input.explicitBottomSnap) {
    return isAtBottom(input.liveScrollTop, input.nextScrollHeight, input.clientHeight, 1)
      ? null
      : input.nextScrollHeight;
  }

  if (input.wasAtBottom) {
    if (input.touchActive) return null;
    return isAtBottom(input.liveScrollTop, input.nextScrollHeight, input.clientHeight, 1)
      ? null
      : input.nextScrollHeight;
  }

  const shiftPx = computeHistoryShiftPx(
    input.savedScrollTop,
    input.rowHeight,
    input.prevLines,
    input.nextLines,
  );
  if (shiftPx === 0) return null;
  return Math.max(0, input.liveScrollTop + shiftPx);
}

export function pointToCell(
  clientX: number,
  clientY: number,
  rect: RectLike,
  cols: number,
  rows: number,
): CellCoord | null {
  if (cols <= 0 || rows <= 0 || rect.width <= 0 || rect.height <= 0) return null;
  const col = Math.floor(((clientX - rect.left) / rect.width) * cols);
  const row = Math.floor(((clientY - rect.top) / rect.height) * rows);
  return {
    x: Math.max(0, Math.min(cols - 1, col)),
    y: Math.max(0, Math.min(rows - 1, row)),
  };
}

/**
 * Maps vertical displacement from the touch anchor into a signed normalized deflection in [-1, 1].
 * Pull up (dy < 0) is negative (older), pull down (dy > 0) is positive (newer), and values inside
 * the center dead zone return 0 to stop scrolling cleanly.
 */
export function trackpointDeflection(
  dy: number,
  deadZonePx = TRACKPOINT_DEAD_ZONE_PX,
  maxDeflectionPx = TRACKPOINT_MAX_DEFLECTION_PX,
): number {
  if (!Number.isFinite(dy)) return 0;
  const absDy = Math.abs(dy);
  if (absDy <= deadZonePx) return 0;
  const span = Math.max(1, maxDeflectionPx - deadZonePx);
  const norm = Math.min(1, (absDy - deadZonePx) / span);
  return dy < 0 ? -norm : norm;
}

function smoothstep(u: number): number {
  const c = Math.max(0, Math.min(1, u));
  return c * c * (3 - 2 * c);
}

/**
 * Keeps tiny pulls (<= 12px) at 1x precision and ramps smoothly to 10x by 40px.
 */
export function trackpointSpeedMultiplier(absDy: number): number {
  if (!Number.isFinite(absDy) || absDy <= TRACKPOINT_PRECISION_END_PX) return 1;
  if (absDy >= TRACKPOINT_BOOST_FULL_PX) return TRACKPOINT_SPEED_MULTIPLIER;
  const u =
    (absDy - TRACKPOINT_PRECISION_END_PX) /
    (TRACKPOINT_BOOST_FULL_PX - TRACKPOINT_PRECISION_END_PX);
  return 1 + (TRACKPOINT_SPEED_MULTIPLIER - 1) * smoothstep(u);
}

/**
 * Sustained same-direction hold acceleration: 1x until 0.35s, then smooth ramp to 2x by 2.35s.
 */
export function trackpointHoldMultiplier(holdSec: number): number {
  if (!Number.isFinite(holdSec) || holdSec <= TRACKPOINT_ACCEL_DELAY_SEC) return 1;
  const progress = (holdSec - TRACKPOINT_ACCEL_DELAY_SEC) / TRACKPOINT_ACCEL_RAMP_SEC;
  return 1 + (TRACKPOINT_ACCEL_MAX_MULTIPLIER - 1) * smoothstep(progress);
}

export function trackpointPrimaryVelocity(
  dy: number,
  rowHeight: number,
  deadZonePx = TRACKPOINT_DEAD_ZONE_PX,
  maxDeflectionPx = TRACKPOINT_MAX_DEFLECTION_PX,
  holdSec = 0,
): number {
  if (!Number.isFinite(rowHeight) || rowHeight <= 0) return 0;
  const signed = trackpointDeflection(dy, deadZonePx, maxDeflectionPx);
  if (signed === 0) return 0;
  const t = Math.abs(signed);
  const baseRowsPerSec =
    PRIMARY_MIN_ROWS_PER_SEC +
    (PRIMARY_BASE_MAX_ROWS_PER_SEC - PRIMARY_MIN_ROWS_PER_SEC) *
      Math.pow(t, TRACKPOINT_CURVE_EXPONENT);
  const rowsPerSec =
    baseRowsPerSec * trackpointSpeedMultiplier(Math.abs(dy)) * trackpointHoldMultiplier(holdSec);
  return Math.sign(signed) * rowsPerSec * rowHeight;
}

export function trackpointAlternateRate(
  dy: number,
  deadZonePx = TRACKPOINT_DEAD_ZONE_PX,
  maxDeflectionPx = TRACKPOINT_MAX_DEFLECTION_PX,
  holdSec = 0,
): number {
  const signed = trackpointDeflection(dy, deadZonePx, maxDeflectionPx);
  if (signed === 0) return 0;
  const t = Math.abs(signed);
  const baseTicksPerSec =
    ALTERNATE_MIN_TICKS_PER_SEC +
    (ALTERNATE_BASE_MAX_TICKS_PER_SEC - ALTERNATE_MIN_TICKS_PER_SEC) *
      Math.pow(t, TRACKPOINT_CURVE_EXPONENT);
  const ticksPerSec =
    baseTicksPerSec * trackpointSpeedMultiplier(Math.abs(dy)) * trackpointHoldMultiplier(holdSec);
  return Math.sign(signed) * ticksPerSec;
}

type State = 'idle' | 'pending' | 'active' | 'native' | 'cancelled';

/**
 * Pure single-finger floating TrackPoint state machine.
 * Anchors at touchstart, activates immediately after a small movement threshold, yields to
 * multi-touch pinch zoom and native panning, and drives continuous time-based primary scrolling
 * or bounded alternate-screen wheel rates without momentum or backlog.
 */
export class TrackPoint {
  private readonly slopPx: number;
  private readonly deadZonePx: number;
  private readonly maxDeflectionPx: number;
  private state: State = 'idle';
  private activeId: number | null = null;
  private anchorX = 0;
  private anchorY = 0;
  private currentX = 0;
  private currentY = 0;
  private primaryAccumPx = 0;
  private wheelAccum = 0;
  private lastDir: -1 | 0 | 1 = 0;
  private holdSec = 0;
  private holdPeakAbsDy = 0;
  private originCell: CellCoord | null = null;
  private didDrag = false;

  constructor(
    slopPx = TRACKPOINT_SLOP_PX,
    deadZonePx = TRACKPOINT_DEAD_ZONE_PX,
    maxDeflectionPx = TRACKPOINT_MAX_DEFLECTION_PX,
  ) {
    this.slopPx = slopPx;
    this.deadZonePx = deadZonePx;
    this.maxDeflectionPx = maxDeflectionPx;
  }

  get isActive(): boolean {
    return this.state === 'active';
  }

  get origin(): CellCoord | null {
    return this.originCell;
  }

  get holdDuration(): number {
    return this.holdSec;
  }

  start(
    id: number,
    x: number,
    y: number,
    touchCount: number,
    originCell: CellCoord | null = null,
  ): TrackPointAction {
    if (touchCount !== 1) {
      this.state = 'cancelled';
      this.activeId = null;
      this.clearMotion();
      this.originCell = null;
      this.didDrag = true;
      return 'cancel';
    }
    this.state = 'pending';
    this.activeId = id;
    this.anchorX = x;
    this.anchorY = y;
    this.currentX = x;
    this.currentY = y;
    this.clearMotion();
    this.originCell = originCell;
    this.didDrag = false;
    return 'pending';
  }

  move(
    id: number,
    x: number,
    y: number,
    touchCount: number,
    canNativePan: CanNativePan,
  ): TrackPointAction {
    if (touchCount !== 1) {
      this.state = 'cancelled';
      this.activeId = null;
      this.clearMotion();
      this.originCell = null;
      this.didDrag = true;
      return 'cancel';
    }

    if (this.state === 'idle' || this.state === 'cancelled' || this.state === 'native') {
      return 'ignore';
    }
    if (this.activeId !== id) {
      return 'ignore';
    }

    this.currentX = x;
    this.currentY = y;

    if (this.state === 'pending') {
      const totalDx = x - this.anchorX;
      const totalDy = y - this.anchorY;
      if (Math.hypot(totalDx, totalDy) < this.slopPx) {
        return 'pending';
      }

      this.didDrag = true;
      if (canNativePan(totalDx, totalDy)) {
        this.state = 'native';
        return 'native';
      }

      this.state = 'active';
      return 'active';
    }

    return 'active';
  }

  stepPrimary(dtSec: number, rowHeight: number): number {
    if (this.state !== 'active' || !Number.isFinite(dtSec) || dtSec <= 0) {
      return 0;
    }
    if (!Number.isFinite(rowHeight) || rowHeight <= 0) {
      return 0;
    }
    const dt = Math.min(dtSec, TRACKPOINT_MAX_DT_SEC);
    const dy = this.currentY - this.anchorY;
    const signed = trackpointDeflection(dy, this.deadZonePx, this.maxDeflectionPx);
    if (signed === 0) {
      this.clearMotion();
      return 0;
    }
    const dir: -1 | 1 = signed > 0 ? 1 : -1;
    if (this.lastDir !== dir) {
      this.primaryAccumPx = 0;
      this.wheelAccum = 0;
      this.resetHold();
      this.lastDir = dir;
    }
    const holdMid = this.advanceHold(dt, Math.abs(dy));
    const velocity = trackpointPrimaryVelocity(
      dy,
      rowHeight,
      this.deadZonePx,
      this.maxDeflectionPx,
      holdMid,
    );
    this.primaryAccumPx += velocity * dt;
    const wholePx = Math.trunc(this.primaryAccumPx);
    if (wholePx !== 0) {
      this.primaryAccumPx -= wholePx;
    }
    return wholePx === 0 ? 0 : wholePx;
  }

  stepAlternate(dtSec: number): AlternateWheelStep | null {
    if (this.state !== 'active' || !Number.isFinite(dtSec) || dtSec <= 0) {
      return null;
    }
    const dt = Math.min(dtSec, TRACKPOINT_MAX_DT_SEC);
    const dy = this.currentY - this.anchorY;
    const signed = trackpointDeflection(dy, this.deadZonePx, this.maxDeflectionPx);
    if (signed === 0) {
      this.clearMotion();
      return null;
    }
    const dir: -1 | 1 = signed > 0 ? 1 : -1;
    if (this.lastDir !== dir) {
      this.primaryAccumPx = 0;
      this.wheelAccum = 0;
      this.resetHold();
      this.lastDir = dir;
    }
    const holdMid = this.advanceHold(dt, Math.abs(dy));
    const rate = trackpointAlternateRate(dy, this.deadZonePx, this.maxDeflectionPx, holdMid);
    this.wheelAccum += Math.abs(rate) * dt;
    const rawCount = Math.trunc(this.wheelAccum);
    if (rawCount <= 0) {
      return null;
    }
    this.wheelAccum -= rawCount;
    return {
      deltaY: dir,
      count: Math.min(rawCount, TRACKPOINT_MAX_WHEEL_PER_FRAME),
    };
  }

  snapshot(): TrackPointSnapshot | null {
    if (this.state !== 'active') return null;
    const dx = this.currentX - this.anchorX;
    const dy = this.currentY - this.anchorY;
    return {
      active: true,
      anchorX: this.anchorX,
      anchorY: this.anchorY,
      currentX: this.currentX,
      currentY: this.currentY,
      dx,
      dy,
      deflection: trackpointDeflection(dy, this.deadZonePx, this.maxDeflectionPx),
    };
  }

  end(remainingTouches: number): TrackPointEndResult {
    const wasDrag =
      this.didDrag ||
      this.state === 'active' ||
      this.state === 'native' ||
      this.state === 'cancelled';

    if (remainingTouches > 0) {
      this.state = 'cancelled';
      this.activeId = null;
      this.clearMotion();
      this.originCell = null;
      this.didDrag = true;
      return { wasDrag: true };
    }

    this.reset();
    return { wasDrag };
  }

  cancel(): TrackPointEndResult {
    this.reset();
    return { wasDrag: true };
  }

  private advanceHold(dt: number, absDy: number): number {
    if (absDy <= TRACKPOINT_PRECISION_END_PX) {
      this.resetHold();
      return 0;
    }
    if (absDy > this.holdPeakAbsDy) {
      this.holdPeakAbsDy = absDy;
    } else if (
      this.holdPeakAbsDy - absDy >= TRACKPOINT_EASE_BACK_MIN_DROP_PX &&
      absDy < this.holdPeakAbsDy * TRACKPOINT_EASE_BACK_RATIO
    ) {
      this.holdSec = 0;
      this.holdPeakAbsDy = absDy;
    }
    const prevHold = this.holdSec;
    this.holdSec = Math.min(
      TRACKPOINT_ACCEL_DELAY_SEC + TRACKPOINT_ACCEL_RAMP_SEC,
      this.holdSec + dt,
    );
    return prevHold + dt * 0.5;
  }

  private resetHold(): void {
    this.holdSec = 0;
    this.holdPeakAbsDy = 0;
  }

  private clearMotion(): void {
    this.primaryAccumPx = 0;
    this.wheelAccum = 0;
    this.lastDir = 0;
    this.resetHold();
  }

  private reset(): void {
    this.state = 'idle';
    this.activeId = null;
    this.clearMotion();
    this.originCell = null;
    this.didDrag = false;
  }
}

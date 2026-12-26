import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ALTERNATE_BASE_MAX_TICKS_PER_SEC,
  ALTERNATE_MAX_TICKS_PER_SEC,
  ALTERNATE_MIN_TICKS_PER_SEC,
  PRIMARY_BASE_MAX_ROWS_PER_SEC,
  PRIMARY_MAX_ROWS_PER_SEC,
  PRIMARY_MIN_ROWS_PER_SEC,
  TRACKPOINT_ACCEL_DELAY_SEC,
  TRACKPOINT_ACCEL_MAX_MULTIPLIER,
  TRACKPOINT_ACCEL_RAMP_SEC,
  TRACKPOINT_BOOST_FULL_PX,
  TRACKPOINT_CURVE_EXPONENT,
  TRACKPOINT_DEAD_ZONE_PX,
  TRACKPOINT_MAX_DEFLECTION_PX,
  TRACKPOINT_MAX_WHEEL_PER_FRAME,
  TRACKPOINT_PRECISION_END_PX,
  TRACKPOINT_SPEED_MULTIPLIER,
  TrackPoint,
  computeScrollUpdate,
  isAtBottom,
  pointToCell,
  shouldKeepBottomOnResize,
  trackpointAlternateRate,
  trackpointDeflection,
  trackpointHoldMultiplier,
  trackpointPrimaryVelocity,
  trackpointSpeedMultiplier,
} from '../src/lib/touch-scroll';

const neverNative = () => false;

describe('TrackPoint curve helpers', () => {
  it('returns 0 inside the center dead zone and signed deflection outside it', () => {
    assert.equal(trackpointDeflection(0), 0);
    assert.equal(trackpointDeflection(TRACKPOINT_DEAD_ZONE_PX), 0);
    assert.equal(trackpointDeflection(-TRACKPOINT_DEAD_ZONE_PX), 0);
    assert.ok(trackpointDeflection(-10) < 0);
    assert.ok(trackpointDeflection(10) > 0);
    assert.equal(trackpointDeflection(-TRACKPOINT_MAX_DEFLECTION_PX * 2), -1);
    assert.equal(trackpointDeflection(TRACKPOINT_MAX_DEFLECTION_PX * 2), 1);
  });

  it('keeps tiny pulls (<= 12px) at 1x precision, transitions smoothly, and hits exact 10x at >= 40px', () => {
    const rowH = 18;
    assert.equal(trackpointSpeedMultiplier(0), 1);
    assert.equal(trackpointSpeedMultiplier(TRACKPOINT_PRECISION_END_PX), 1);
    assert.equal(trackpointSpeedMultiplier(TRACKPOINT_BOOST_FULL_PX), TRACKPOINT_SPEED_MULTIPLIER);
    assert.equal(trackpointSpeedMultiplier(TRACKPOINT_MAX_DEFLECTION_PX), TRACKPOINT_SPEED_MULTIPLIER);

    // Strictly monotonic smooth transition between 12px and 40px.
    let prevMult = 1;
    for (let px = TRACKPOINT_PRECISION_END_PX + 2; px < TRACKPOINT_BOOST_FULL_PX; px += 2) {
      const m = trackpointSpeedMultiplier(px);
      assert.ok(m > prevMult && m < TRACKPOINT_SPEED_MULTIPLIER);
      prevMult = m;
    }

    // Precision pulls (<= 12px) remain gentle 1x v0.5.0 rates.
    const tTiny = (10 - TRACKPOINT_DEAD_ZONE_PX) / (TRACKPOINT_MAX_DEFLECTION_PX - TRACKPOINT_DEAD_ZONE_PX);
    const v05TinyPrimary =
      (PRIMARY_MIN_ROWS_PER_SEC +
        (PRIMARY_BASE_MAX_ROWS_PER_SEC - PRIMARY_MIN_ROWS_PER_SEC) * Math.pow(tTiny, TRACKPOINT_CURVE_EXPONENT)) *
      rowH;
    const v05TinyAlt =
      ALTERNATE_MIN_TICKS_PER_SEC +
      (ALTERNATE_BASE_MAX_TICKS_PER_SEC - ALTERNATE_MIN_TICKS_PER_SEC) * Math.pow(tTiny, TRACKPOINT_CURVE_EXPONENT);
    assert.ok(Math.abs(trackpointPrimaryVelocity(-10, rowH) - -v05TinyPrimary) < 1e-9);
    assert.ok(Math.abs(trackpointAlternateRate(-10) - -v05TinyAlt) < 1e-9);

    // Normal and full pulls (>= 40px) are exact 10x v0.5.0 rates in both modes.
    for (const px of [40, 66, TRACKPOINT_MAX_DEFLECTION_PX]) {
      const t = (px - TRACKPOINT_DEAD_ZONE_PX) / (TRACKPOINT_MAX_DEFLECTION_PX - TRACKPOINT_DEAD_ZONE_PX);
      const v05Primary =
        (PRIMARY_MIN_ROWS_PER_SEC +
          (PRIMARY_BASE_MAX_ROWS_PER_SEC - PRIMARY_MIN_ROWS_PER_SEC) * Math.pow(t, TRACKPOINT_CURVE_EXPONENT)) *
        rowH;
      const v05Alt =
        ALTERNATE_MIN_TICKS_PER_SEC +
        (ALTERNATE_BASE_MAX_TICKS_PER_SEC - ALTERNATE_MIN_TICKS_PER_SEC) * Math.pow(t, TRACKPOINT_CURVE_EXPONENT);
      assert.ok(Math.abs(trackpointPrimaryVelocity(-px, rowH) - -v05Primary * 10) < 1e-9);
      assert.ok(Math.abs(trackpointPrimaryVelocity(px, rowH) - v05Primary * 10) < 1e-9);
      assert.ok(Math.abs(trackpointAlternateRate(-px) - -v05Alt * 10) < 1e-9);
      assert.ok(Math.abs(trackpointAlternateRate(px) - v05Alt * 10) < 1e-9);
    }

    assert.equal(PRIMARY_MAX_ROWS_PER_SEC, 900);
    assert.equal(ALTERNATE_MAX_TICKS_PER_SEC, 240);
    assert.equal(trackpointPrimaryVelocity(-TRACKPOINT_MAX_DEFLECTION_PX, rowH), -900 * rowH);
    assert.equal(trackpointPrimaryVelocity(TRACKPOINT_MAX_DEFLECTION_PX, rowH), 900 * rowH);
    assert.equal(trackpointAlternateRate(-TRACKPOINT_MAX_DEFLECTION_PX), -240);
    assert.equal(trackpointAlternateRate(TRACKPOINT_MAX_DEFLECTION_PX * 3), 240);
  });

  it('ramps hold acceleration smoothly from 1x after 350ms to 2x cap at 2.35s', () => {
    assert.equal(trackpointHoldMultiplier(0), 1);
    assert.equal(trackpointHoldMultiplier(TRACKPOINT_ACCEL_DELAY_SEC), 1);
    const midHold = TRACKPOINT_ACCEL_DELAY_SEC + TRACKPOINT_ACCEL_RAMP_SEC * 0.5;
    assert.ok(Math.abs(trackpointHoldMultiplier(midHold) - 1.5) < 1e-9);
    const fullHold = TRACKPOINT_ACCEL_DELAY_SEC + TRACKPOINT_ACCEL_RAMP_SEC;
    assert.equal(trackpointHoldMultiplier(fullHold), TRACKPOINT_ACCEL_MAX_MULTIPLIER);
    assert.equal(trackpointHoldMultiplier(fullHold + 10), TRACKPOINT_ACCEL_MAX_MULTIPLIER);

    // Full pull at max hold hits 2x extra (1800 rows/s primary, 480 ticks/s alternate).
    assert.equal(trackpointPrimaryVelocity(TRACKPOINT_MAX_DEFLECTION_PX, 18, undefined, undefined, fullHold), 1800 * 18);
    assert.equal(trackpointAlternateRate(TRACKPOINT_MAX_DEFLECTION_PX, undefined, undefined, fullHold), 480);
  });
});

describe('TrackPoint', () => {
  it('treats small movement under slop as tap and keeps overlay inactive', () => {
    const tp = new TrackPoint(8);
    assert.equal(tp.start(1, 100, 200, 1), 'pending');
    assert.equal(tp.move(1, 102, 204, 1, neverNative), 'pending');
    assert.equal(tp.isActive, false);
    assert.equal(tp.snapshot(), null);
    assert.equal(tp.stepPrimary(0.016, 18), 0);
    assert.equal(tp.stepAlternate(0.016), null);
    assert.deepEqual(tp.end(0), { wasDrag: false });
  });

  it('activates immediately past slop, scrolls continuously while held stationary, and stops in dead zone', () => {
    const tp = new TrackPoint(8);
    tp.start(1, 100, 300, 1);

    // Pull up by 40px (negative -> older history).
    assert.equal(tp.move(1, 100, 260, 1, neverNative), 'active');
    assert.equal(tp.isActive, true);
    const snap = tp.snapshot();
    assert.ok(snap && snap.dy === -40 && snap.deflection < 0);

    // Sustained stationary hold continues emitting negative pixel deltas over multiple frames.
    let totalUp = 0;
    for (let i = 0; i < 10; i++) {
      totalUp += tp.stepPrimary(0.016, 18);
    }
    assert.ok(totalUp < -150);

    // Return into center dead zone -> stops cleanly and resets hold timer.
    assert.equal(tp.move(1, 100, 297, 1, neverNative), 'active');
    assert.equal(tp.snapshot()?.deflection, 0);
    for (let i = 0; i < 5; i++) {
      assert.equal(tp.stepPrimary(0.016, 18), 0);
    }
    assert.equal(tp.holdDuration, 0);

    // Reverse cleanly by pulling down (positive -> newer output).
    assert.equal(tp.move(1, 100, 360, 1, neverNative), 'active');
    assert.ok((tp.snapshot()?.deflection ?? 0) > 0);
    let totalDown = 0;
    for (let i = 0; i < 10; i++) {
      totalDown += tp.stepPrimary(0.016, 18);
    }
    assert.ok(totalDown > 150);

    // Release stops immediately with no momentum.
    assert.deepEqual(tp.end(0), { wasDrag: true });
    assert.equal(tp.isActive, false);
    assert.equal(tp.snapshot(), null);
    assert.equal(tp.holdDuration, 0);
    assert.equal(tp.stepPrimary(0.016, 18), 0);
  });

  it('accelerates over sustained same-direction hold and resets on reversal, ease-back, precision, release, and cancel without resetting on jitter', () => {
    const tp = new TrackPoint(8);
    tp.start(1, 100, 300, 1);
    tp.move(1, 100, 240, 1, neverNative); // dy = -60

    // Measure first 0.25s (before 0.35s delay -> 1x).
    let earlyPx = 0;
    for (let i = 0; i < 15; i++) {
      earlyPx += Math.abs(tp.stepPrimary(1 / 60, 18));
    }

    // Hold through 2.35s with small finger jitter (+/- 6px) -> jitter must NOT reset hold acceleration.
    for (let i = 0; i < 140; i++) {
      const jitter = (i % 3) - 1; // -1, 0, +1
      tp.move(1, 100, 240 + jitter * 5, 1, neverNative);
      tp.stepPrimary(1 / 60, 18);
    }
    assert.ok(tp.holdDuration >= TRACKPOINT_ACCEL_DELAY_SEC + TRACKPOINT_ACCEL_RAMP_SEC - 1e-6);

    // Measure 0.25s at steady -60px while capped at 2x -> should be ~2x earlyPx.
    tp.move(1, 100, 240, 1, neverNative);
    let cappedPx = 0;
    for (let i = 0; i < 15; i++) {
      cappedPx += Math.abs(tp.stepPrimary(1 / 60, 18));
    }
    assert.ok(Math.abs(cappedPx / earlyPx - 2) < 0.05);

    // Ease back significantly (from peak ~65px down to 35px: drop 30px >= 16 and 35/65 < 0.65) -> resets hold.
    tp.move(1, 100, 265, 1, neverNative);
    tp.stepPrimary(1 / 60, 18);
    assert.ok(tp.holdDuration < 0.05);

    // Build hold again at -100px, then ease back into precision (<= 12px) -> resets hold to 0.
    tp.move(1, 100, 200, 1, neverNative);
    for (let i = 0; i < 60; i++) tp.stepPrimary(1 / 60, 18);
    assert.ok(tp.holdDuration > 0.9);
    tp.move(1, 100, 290, 1, neverNative); // dy = -10 (precision)
    tp.stepPrimary(1 / 60, 18);
    assert.equal(tp.holdDuration, 0);

    // Build hold again, then reverse direction -> resets hold.
    tp.move(1, 100, 200, 1, neverNative);
    for (let i = 0; i < 60; i++) tp.stepPrimary(1 / 60, 18);
    assert.ok(tp.holdDuration > 0.9);
    tp.move(1, 100, 400, 1, neverNative); // dy = +100
    tp.stepPrimary(1 / 60, 18);
    assert.ok(tp.holdDuration < 0.05);

    // Cancel resets hold.
    tp.cancel();
    assert.equal(tp.holdDuration, 0);
  });

  it('is frame-rate independent across 30/60/120 fps and never catches up after stalls', () => {
    const runAtFps = (fps: number): number => {
      const tp = new TrackPoint(8);
      tp.start(1, 100, 300, 1);
      tp.move(1, 100, 240, 1, neverNative); // dy = -60
      const dt = 1 / fps;
      let total = 0;
      for (let i = 0; i < fps * 3; i++) {
        total += Math.abs(tp.stepPrimary(dt, 18));
      }
      return total;
    };

    const dist30 = runAtFps(30);
    const dist60 = runAtFps(60);
    const dist120 = runAtFps(120);

    assert.ok(Math.abs(dist30 - dist60) / dist60 < 0.01);
    assert.ok(Math.abs(dist120 - dist60) / dist60 < 0.01);

    // Stall dt = 5.0s is clamped to 0.05s (no catch-up).
    const tp = new TrackPoint(8);
    tp.start(1, 100, 300, 1);
    tp.move(1, 100, 174, 1, neverNative); // full pull dy = -126 (900 rows/s * 18px = 16200 px/s)
    const stallPx = Math.abs(tp.stepPrimary(5.0, 18));
    assert.ok(stallPx <= 900 * 18 * 0.05 + 1);
    assert.ok(tp.holdDuration <= 0.05 + 1e-9);
  });

  it('drives alternate-screen wheel at 10x target rate with bounded per-frame cap, stable origin cell, and stall clamping', () => {
    const tp = new TrackPoint(8);
    const origin = { x: 12, y: 7 };
    tp.start(1, 120, 240, 1, origin);

    // Pull down to full deflection (newer -> deltaY = +1, base 240 ticks/s = 4 ticks per 1/60s frame).
    assert.equal(tp.move(1, 120, 400, 1, neverNative), 'active');
    assert.deepEqual(tp.origin, origin);

    let totalTicks = 0;
    for (let i = 0; i < 15; i++) {
      const step = tp.stepAlternate(1 / 60);
      assert.ok(step !== null);
      assert.equal(step.deltaY, 1);
      assert.ok(step.count <= TRACKPOINT_MAX_WHEEL_PER_FRAME);
      totalTicks += step.count;
    }
    // 0.25s at 240 ticks/s = 60 ticks.
    assert.equal(totalTicks, 60);

    // Huge frame dt (e.g. tab hiccup) is clamped and never exceeds per-frame cap.
    const hiccup = tp.stepAlternate(5.0);
    assert.ok(hiccup === null || hiccup.count <= TRACKPOINT_MAX_WHEEL_PER_FRAME);

    // Origin cell stays anchored even when finger moves far away.
    tp.move(1, 20, 40, 1, neverNative);
    assert.deepEqual(tp.origin, origin);

    // Reverse direction up -> negative wheel ticks.
    let upTicks = 0;
    for (let i = 0; i < 15; i++) {
      const step = tp.stepAlternate(1 / 60);
      if (step) {
        assert.equal(step.deltaY, -1);
        upTicks += step.count;
      }
    }
    assert.equal(upTicks, 60);
    assert.deepEqual(tp.end(0), { wasDrag: true });
    assert.equal(tp.origin, null);
  });

  it('cancels cleanly on pinch zoom (2+ touches) and ignores leftover single-finger moves', () => {
    const tp = new TrackPoint(8);
    tp.start(1, 50, 200, 1);
    assert.equal(tp.move(1, 50, 170, 1, neverNative), 'active');

    // Second finger lands for pinch zoom.
    assert.equal(tp.start(2, 120, 220, 2), 'cancel');
    assert.equal(tp.isActive, false);
    assert.equal(tp.move(1, 50, 140, 2, neverNative), 'cancel');

    // One finger lifts while the other remains down.
    assert.deepEqual(tp.end(1), { wasDrag: true });
    assert.equal(tp.move(1, 50, 100, 1, neverNative), 'ignore');

    // Final finger lifts; next gesture starts fresh and can tap.
    assert.deepEqual(tp.end(0), { wasDrag: true });
    tp.start(3, 50, 200, 1);
    assert.deepEqual(tp.end(0), { wasDrag: false });
  });

  it('yields to native pan without activating TrackPoint', () => {
    const tp = new TrackPoint(8);
    tp.start(1, 50, 200, 1);

    assert.equal(tp.move(1, 90, 202, 1, () => true), 'native');
    assert.equal(tp.isActive, false);
    assert.equal(tp.snapshot(), null);
    // Subsequent moves stay native and never activate TrackPoint.
    assert.equal(tp.move(1, 140, 120, 1, neverNative), 'ignore');
    assert.deepEqual(tp.end(0), { wasDrag: true });
  });

  it('resets immediately and suppresses tap on cancel', () => {
    const tp = new TrackPoint(8);
    tp.start(1, 50, 200, 1);
    assert.equal(tp.move(1, 50, 160, 1, neverNative), 'active');
    assert.deepEqual(tp.cancel(), { wasDrag: true });
    assert.equal(tp.isActive, false);
    assert.equal(tp.snapshot(), null);
    assert.equal(tp.move(1, 50, 120, 1, neverNative), 'ignore');
  });
});

describe('pointToCell', () => {
  const rect = { left: 10, top: 20, width: 400, height: 360 }; // 40 cols x 20 rows -> 10x18 px cells

  it('maps client coordinates to 0-based cell indices relative to screen rect', () => {
    assert.deepEqual(pointToCell(10, 20, rect, 40, 20), { x: 0, y: 0 });
    assert.deepEqual(pointToCell(25, 45, rect, 40, 20), { x: 1, y: 1 });
    assert.deepEqual(pointToCell(409, 379, rect, 40, 20), { x: 39, y: 19 });
  });

  it('clamps out-of-bounds coordinates to valid 0-based cell bounds', () => {
    assert.deepEqual(pointToCell(-50, -10, rect, 40, 20), { x: 0, y: 0 });
    assert.deepEqual(pointToCell(999, 999, rect, 40, 20), { x: 39, y: 19 });
  });

  it('returns null for degenerate screen rects or grid sizes', () => {
    assert.equal(pointToCell(10, 20, { left: 0, top: 0, width: 0, height: 100 }, 40, 20), null);
    assert.equal(pointToCell(10, 20, rect, 0, 20), null);
  });
});

describe('isAtBottom', () => {
  it('treats non-overflowing viewports and scroll positions within tolerance as bottom', () => {
    assert.equal(isAtBottom(0, 300, 400), true);
    assert.equal(isAtBottom(0, 402, 400), true);
    assert.equal(isAtBottom(598, 1000, 400), true);
    assert.equal(isAtBottom(596, 1000, 400), true);
    assert.equal(isAtBottom(590, 1000, 400), false);
  });
});

describe('shouldKeepBottomOnResize', () => {
  it('preserves bottom follow only when viewport shrinks while already following bottom', () => {
    assert.equal(shouldKeepBottomOnResize(true, 600, 320), true);
    assert.equal(shouldKeepBottomOnResize(false, 600, 320), false);
    assert.equal(shouldKeepBottomOnResize(true, 600, 600), false);
    assert.equal(shouldKeepBottomOnResize(true, 320, 600), false);
    assert.equal(shouldKeepBottomOnResize(true, 0, 320), false);
  });
});

describe('computeScrollUpdate', () => {
  const mkLines = (start: number, count: number) =>
    Array.from({ length: count }, (_, i) => `line-${start + i}`);

  it('pins to bottom on first render, new output while following, explicit snap, and exiting alternate', () => {
    const lines = mkLines(0, 50);
    assert.equal(
      computeScrollUpdate({
        wasAtBottom: false,
        wasAlternate: false,
        isAlternate: false,
        hasRendered: false,
        explicitBottomSnap: false,
        touchActive: false,
        savedScrollTop: 0,
        liveScrollTop: 0,
        nextScrollHeight: 900,
        clientHeight: 400,
        rowHeight: 18,
        prevLines: [],
        nextLines: lines,
      }),
      900,
    );
    assert.equal(
      computeScrollUpdate({
        wasAtBottom: true,
        wasAlternate: false,
        isAlternate: false,
        hasRendered: true,
        explicitBottomSnap: false,
        touchActive: false,
        savedScrollTop: 500,
        liveScrollTop: 500,
        nextScrollHeight: 954,
        clientHeight: 400,
        rowHeight: 18,
        prevLines: lines,
        nextLines: mkLines(0, 53),
      }),
      954,
    );
    // Explicit typed input / paste snaps to bottom even from scrolled-up history or active touch.
    assert.equal(
      computeScrollUpdate({
        wasAtBottom: false,
        wasAlternate: false,
        isAlternate: false,
        hasRendered: true,
        explicitBottomSnap: true,
        touchActive: true,
        savedScrollTop: 300,
        liveScrollTop: 300,
        nextScrollHeight: 954,
        clientHeight: 400,
        rowHeight: 18,
        prevLines: lines,
        nextLines: mkLines(0, 53),
      }),
      954,
    );
    assert.equal(
      computeScrollUpdate({
        wasAtBottom: false,
        wasAlternate: true,
        isAlternate: false,
        hasRendered: true,
        explicitBottomSnap: false,
        touchActive: false,
        savedScrollTop: 0,
        liveScrollTop: 0,
        nextScrollHeight: 900,
        clientHeight: 400,
        rowHeight: 18,
        prevLines: mkLines(0, 24),
        nextLines: lines,
      }),
      900,
    );
  });

  it('returns null without rewriting scrollTop when reading history, already at bottom, or actively dragging', () => {
    const prev = mkLines(0, 100);
    const next = mkLines(0, 108);
    // Reading history with new output appended at bottom: leave live scrollTop untouched (preserve momentum).
    assert.equal(
      computeScrollUpdate({
        wasAtBottom: false,
        wasAlternate: false,
        isAlternate: false,
        hasRendered: true,
        explicitBottomSnap: false,
        touchActive: false,
        savedScrollTop: 360,
        liveScrollTop: 320,
        nextScrollHeight: 1944,
        clientHeight: 400,
        rowHeight: 18,
        prevLines: prev,
        nextLines: next,
      }),
      null,
    );
    // Already at bottom with unchanged scrollHeight: avoid redundant scrollTop write.
    assert.equal(
      computeScrollUpdate({
        wasAtBottom: true,
        wasAlternate: false,
        isAlternate: false,
        hasRendered: true,
        explicitBottomSnap: false,
        touchActive: false,
        savedScrollTop: 1400,
        liveScrollTop: 1400,
        nextScrollHeight: 1800,
        clientHeight: 400,
        rowHeight: 18,
        prevLines: prev,
        nextLines: prev,
      }),
      null,
    );
    // Active finger drag in primary mode: do not fight the user's finger.
    assert.equal(
      computeScrollUpdate({
        wasAtBottom: true,
        wasAlternate: false,
        isAlternate: false,
        hasRendered: true,
        explicitBottomSnap: false,
        touchActive: true,
        savedScrollTop: 1400,
        liveScrollTop: 1380,
        nextScrollHeight: 1854,
        clientHeight: 400,
        rowHeight: 18,
        prevLines: prev,
        nextLines: next,
      }),
      null,
    );
  });

  it('compensates relative to liveScrollTop when capped scrollback trims lines from the top', () => {
    const prev = mkLines(0, 100);
    const next = mkLines(5, 100); // 5 lines trimmed from top, 5 appended at bottom
    assert.equal(
      computeScrollUpdate({
        wasAtBottom: false,
        wasAlternate: false,
        isAlternate: false,
        hasRendered: true,
        explicitBottomSnap: false,
        touchActive: false,
        savedScrollTop: 365, // row 20 + 5px
        liveScrollTop: 340, // native fling moved 25px during tick()
        nextScrollHeight: 1800,
        clientHeight: 400,
        rowHeight: 18,
        prevLines: prev,
        nextLines: next,
      }),
      340 - 5 * 18,
    );
  });

  it('resets scrollTop to 0 only when entering alternate screen with nonzero offset and leaves alternate pan untouched', () => {
    assert.equal(
      computeScrollUpdate({
        wasAtBottom: true,
        wasAlternate: false,
        isAlternate: true,
        hasRendered: true,
        explicitBottomSnap: false,
        touchActive: false,
        savedScrollTop: 500,
        liveScrollTop: 500,
        nextScrollHeight: 432,
        clientHeight: 400,
        rowHeight: 18,
        prevLines: mkLines(0, 80),
        nextLines: mkLines(0, 24),
      }),
      0,
    );
    assert.equal(
      computeScrollUpdate({
        wasAtBottom: false,
        wasAlternate: true,
        isAlternate: true,
        hasRendered: true,
        explicitBottomSnap: false,
        touchActive: false,
        savedScrollTop: 42,
        liveScrollTop: 42,
        nextScrollHeight: 600,
        clientHeight: 400,
        rowHeight: 18,
        prevLines: mkLines(0, 30),
        nextLines: mkLines(0, 30),
      }),
      null,
    );
  });
});

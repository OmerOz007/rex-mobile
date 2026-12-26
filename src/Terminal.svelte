<script lang="ts">
  import { onMount, tick } from 'svelte';
  import Composer from './Composer.svelte';
  import Grid, {
    CELL_PROBE_TEXT,
    ROW_HEIGHT_RATIO,
    TERMINAL_FONT_FAMILY,
    measureProbeCell,
  } from './Grid.svelte';
  import KeyBar from './KeyBar.svelte';
  import {
    SENTINEL,
    applyModifiers,
    extractCommittedInput,
    keyEventToSequence,
  } from './lib/input';
  import { decodeSnapshot, type Snapshot } from './lib/snapshot';
  import {
    TRACKPOINT_SLOP_PX,
    TrackPoint,
    computeScrollUpdate,
    isAtBottom,
    pointToCell,
    shouldKeepBottomOnResize,
  } from './lib/touch-scroll';
  import type { Frame } from './lib/screen';
  import { fitsCompose, type Session } from './lib/session';

  interface Props {
    session: Session;
    epoch: number;
    ready: boolean;
    fitting: boolean;
    fontSize: number;
  }

  let { session, epoch, ready, fitting, fontSize }: Props = $props();

  let viewportEl = $state.raw<HTMLDivElement | null>(null);
  let hostEl = $state.raw<HTMLDivElement | null>(null);
  let probeEl = $state.raw<HTMLSpanElement | null>(null);
  let inputEl = $state.raw<HTMLTextAreaElement | null>(null);
  let composerRef = $state.raw<ReturnType<typeof Composer> | null>(null);

  let snapshot = $state.raw<Snapshot | null>(null);
  let cellSize = $state.raw<{ width: number; height: number } | null>(null);
  const alternate = $derived(snapshot?.alternate ?? false);
  const isReady = $derived(ready);

  // Scoped to the keyed epoch instance in memory; never persisted or transferred across targets.
  let mode = $state<'compose' | 'direct'>('compose');
  let draft = $state('');
  let submitError = $state('');
  let tooLarge = $derived(draft.length > 0 && !fitsCompose(draft));

  let ctrl = $state(false);
  let alt = $state(false);
  let keyboardOpen = $state(false);
  let composing = false;
  let followBottom = true;
  let scrollToBottomSeq = 0;
  let lastClientHeight = 0;
  let primaryTouchActive = false;

  // Tap vs drag gesture tracking on the terminal viewport.
  let tapStart: { x: number; y: number; id: number } | null = null;
  let lastTapWasScroll = false;
  let suppressNextClick = false;

  function snapshotLineTexts(snap: Snapshot): string[] {
    const out: string[] = new Array(snap.lines.length);
    for (let i = 0; i < snap.lines.length; i++) {
      const runs = snap.lines[i];
      let text = '';
      for (let j = 0; j < runs.length; j++) {
        text += runs[j].text;
      }
      out[i] = text;
    }
    return out;
  }

  function resetInputEl() {
    if (!inputEl) return;
    inputEl.value = SENTINEL;
    try {
      inputEl.setSelectionRange(SENTINEL.length, SENTINEL.length);
    } catch {
      // Ignore if element is not focusable/selectable yet.
    }
  }

  function clearSticky() {
    if (ctrl) ctrl = false;
    if (alt) alt = false;
  }

  function snapToPrimaryBottom() {
    if (!viewportEl || snapshot?.alternate) return;
    scrollToBottomSeq++;
    followBottom = true;
    viewportEl.scrollTop = viewportEl.scrollHeight;
  }

  function sendData(data: string) {
    if (!ready || !data) return;
    snapToPrimaryBottom();
    session.input(epoch, data);
  }

  function sendPaste(text: string) {
    if (!ready || !text) return;
    snapToPrimaryBottom();
    session.paste(epoch, text);
  }

  export function paste(targetEpoch: number, text: string): void {
    if (!ready || !text || targetEpoch !== epoch) return;
    if (mode === 'compose') {
      submitError = '';
      if (composerRef) {
        composerRef.insertAtSelection(text);
      } else {
        draft += text;
      }
      return;
    }
    sendPaste(text);
  }

  function submitDraft() {
    const text = composerRef ? composerRef.currentText() : draft;
    if (!text) return;
    if (!fitsCompose(text)) {
      submitError = 'Message exceeds 60 KiB limit.';
      return;
    }
    if (!ready) {
      submitError = 'Terminal is not ready yet.';
      return;
    }
    const accepted = session.submit(epoch, text);
    if (accepted) {
      submitError = '';
      if (composerRef) {
        composerRef.clearAfterSubmit();
      } else {
        draft = '';
      }
      snapToPrimaryBottom();
    } else {
      submitError = 'Could not send message. Draft preserved.';
    }
  }

  function submitFromEnter() {
    const text = composerRef ? composerRef.currentText() : draft;
    if (!text) {
      if (ready) sendData('\r');
      return;
    }
    submitDraft();
  }

  function handleComposeRemoteKey(data: string, consumedSticky: boolean) {
    if (!ready) return;
    if (consumedSticky) clearSticky();
    sendData(data);
  }

  function focusInput() {
    if (!ready) return;
    if (mode === 'compose') {
      composerRef?.focus();
      return;
    }
    if (!inputEl) return;
    resetInputEl();
    inputEl.focus({ preventScroll: true });
  }

  function toggleKeyboard() {
    if (!ready) return;
    if (mode === 'compose') {
      if (keyboardOpen) {
        composerRef?.blur();
      } else {
        composerRef?.focus();
      }
      return;
    }
    if (!inputEl) return;
    if (keyboardOpen) {
      inputEl.blur();
    } else {
      focusInput();
    }
  }

  async function toggleMode() {
    const wasFocused = keyboardOpen;
    submitError = '';
    mode = mode === 'compose' ? 'direct' : 'compose';
    await tick();
    if (wasFocused && ready) {
      focusInput();
    } else {
      keyboardOpen = false;
    }
  }

  function handleKeyBarKey(seq: string) {
    if (!ready) return;
    if (mode === 'compose' && seq === '\r' && !ctrl && !alt) {
      submitFromEnter();
      return;
    }
    // Apply sticky Ctrl/Alt to single-char sequences (e.g. Enter/Tab/Esc) or arrows.
    if (ctrl || alt) {
      const arrow = /^\x1b\[([ABCD])$/.exec(seq);
      if (arrow) {
        const param = (alt ? 2 : 0) + (ctrl ? 4 : 0) + 1;
        sendData(`\x1b[1;${param}${arrow[1]}`);
      } else {
        sendData(applyModifiers(seq, { ctrl, alt }));
      }
      clearSticky();
      return;
    }
    sendData(seq);
  }

  function measureCellSize(): { width: number; height: number } | null {
    const measured = measureProbeCell(probeEl, fontSize);
    if (measured) {
      if (
        !cellSize ||
        Math.abs(cellSize.width - measured.width) > 0.001 ||
        Math.abs(cellSize.height - measured.height) > 0.001
      ) {
        cellSize = measured;
      }
      return measured;
    }
    return cellSize;
  }

  function measureAndReportLayout() {
    if (!viewportEl) return;
    const cell = measureCellSize();
    if (!cell) return;

    const vpStyle = getComputedStyle(viewportEl);
    const padX = (parseFloat(vpStyle.paddingLeft) || 0) + (parseFloat(vpStyle.paddingRight) || 0);
    const padY = (parseFloat(vpStyle.paddingTop) || 0) + (parseFloat(vpStyle.paddingBottom) || 0);

    const availW = viewportEl.clientWidth - padX;
    const availH = viewportEl.clientHeight - padY;
    if (availW <= 0 || availH <= 0) return;

    const cols = Math.floor(availW / cell.width);
    const rows = Math.floor(availH / cell.height);
    session.layout(epoch, { cols, rows });

    if (
      followBottom &&
      !snapshot?.alternate &&
      !primaryTouchActive &&
      !isAtBottom(viewportEl.scrollTop, viewportEl.scrollHeight, viewportEl.clientHeight, 1)
    ) {
      viewportEl.scrollTop = viewportEl.scrollHeight;
    }
    lastClientHeight = viewportEl.clientHeight;
  }

  function activeGridRect(): { left: number; top: number; width: number; height: number } | null {
    if (!hostEl || !snapshot) return null;
    const gridEl = hostEl.querySelector('.rex-grid');
    if (!gridEl) return null;
    const rect = gridEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;

    const rowH = cellSize?.height ?? fontSize * ROW_HEIGHT_RATIO;
    const historyRows = Math.max(0, snapshot.lines.length - snapshot.rows);
    return {
      left: rect.left,
      top: rect.top + historyRows * rowH,
      width: rect.width,
      height: Math.max(1, snapshot.rows * rowH),
    };
  }

  function canNativePan(totalDx: number, totalDy: number): boolean {
    if (!viewportEl || !snapshot) return true;
    if (!snapshot.alternate) {
      if (fitting) return false;
      const canPanX = viewportEl.scrollWidth > viewportEl.clientWidth + 1;
      return canPanX && Math.abs(totalDx) > Math.abs(totalDy);
    }
    if (!ready) return true;
    if (fitting) return false;
    const canPanX = viewportEl.scrollWidth > viewportEl.clientWidth + 1;
    const maxScrollTop = Math.max(0, viewportEl.scrollHeight - viewportEl.clientHeight);
    const canPanY = maxScrollTop > 1;

    if (canPanX && Math.abs(totalDx) > Math.abs(totalDy)) {
      return true;
    }
    if (canPanY) {
      if (totalDy > 0 && viewportEl.scrollTop > 0) return true;
      if (totalDy < 0 && viewportEl.scrollTop < maxScrollTop - 1) return true;
    }
    return false;
  }

  function handleViewportScroll() {
    if (!viewportEl || snapshot?.alternate) return;
    if (shouldKeepBottomOnResize(followBottom, lastClientHeight, viewportEl.clientHeight)) {
      return;
    }
    lastClientHeight = viewportEl.clientHeight;
    followBottom = isAtBottom(
      viewportEl.scrollTop,
      viewportEl.scrollHeight,
      viewportEl.clientHeight,
    );
  }

  function handlePointerDown(e: PointerEvent) {
    if (e.pointerType === 'touch') return;
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    tapStart = { x: e.clientX, y: e.clientY, id: e.pointerId };
    lastTapWasScroll = false;
    suppressNextClick = false;
  }

  function handlePointerMove(e: PointerEvent) {
    if (e.pointerType === 'touch' || !tapStart || tapStart.id !== e.pointerId) return;
    if (Math.hypot(e.clientX - tapStart.x, e.clientY - tapStart.y) > 8) {
      lastTapWasScroll = true;
    }
  }

  function handlePointerUp(e: PointerEvent) {
    if (e.pointerType === 'touch' || !tapStart || tapStart.id !== e.pointerId) return;
    const moved = Math.hypot(e.clientX - tapStart.x, e.clientY - tapStart.y) > 8;
    tapStart = null;
    if (moved) {
      lastTapWasScroll = true;
    }
  }

  function handlePointerCancel(e: PointerEvent) {
    if (e.pointerType === 'touch') return;
    tapStart = null;
    lastTapWasScroll = true;
  }

  function handleViewportClick() {
    if (suppressNextClick || lastTapWasScroll) {
      suppressNextClick = false;
      lastTapWasScroll = false;
      return;
    }
    const docSel = window.getSelection();
    if (docSel && !docSel.isCollapsed) return;
    focusInput();
  }

  function handleKeyDown(e: KeyboardEvent) {
    if (!ready) return;
    if (e.isComposing || composing || e.keyCode === 229) return;

    const result = keyEventToSequence(e, { ctrl, alt });
    if (!result) return;

    e.preventDefault();
    if (result.consumedSticky) clearSticky();
    sendData(result.data);
  }

  function handleCompositionStart() {
    composing = true;
  }

  function commitFromInput(inputType?: string) {
    if (!inputEl) return;
    const extracted = extractCommittedInput(inputEl.value, inputType);
    resetInputEl();
    if (extracted.kind === 'none') return;

    if (extracted.kind === 'paste') {
      clearSticky();
      sendPaste(extracted.data);
      return;
    }

    const data = ctrl || alt ? applyModifiers(extracted.data, { ctrl, alt }) : extracted.data;
    if (ctrl || alt) clearSticky();
    sendData(data);
  }

  function handleCompositionEnd() {
    composing = false;
    commitFromInput('insertCompositionText');
  }

  function handleInput(e: Event) {
    if (!ready || composing) return;
    const ie = e as InputEvent;
    if (ie.isComposing) return;
    commitFromInput(ie.inputType);
  }

  function handlePaste(e: ClipboardEvent) {
    if (!ready) return;
    const text = e.clipboardData?.getData('text/plain');
    if (!text) return;
    e.preventDefault();
    clearSticky();
    resetInputEl();
    sendPaste(text);
  }

  interface TrackPointOverlay {
    anchorX: number;
    anchorY: number;
    nubX: number;
    nubY: number;
    tetherLen: number;
    tetherAngle: number;
    deflection: number;
  }

  const trackPoint = new TrackPoint(TRACKPOINT_SLOP_PX);
  let tpOverlay = $state.raw<TrackPointOverlay | null>(null);
  let tpRafId = 0;
  let tpLastTime = 0;

  function updateTrackPointOverlay() {
    const snap = trackPoint.snapshot();
    if (!snap || !viewportEl) {
      tpOverlay = null;
      return;
    }
    const rect = viewportEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      tpOverlay = null;
      return;
    }
    const anchorX = Math.max(0, Math.min(rect.width, snap.anchorX - rect.left));
    const anchorY = Math.max(0, Math.min(rect.height, snap.anchorY - rect.top));
    const tipX = Math.max(0, Math.min(rect.width, snap.currentX - rect.left));
    const tipY = Math.max(0, Math.min(rect.height, snap.currentY - rect.top));
    const dx = tipX - anchorX;
    const dy = tipY - anchorY;
    const dist = Math.hypot(dx, dy);
    const nubDist = dist > 0 ? 18 * Math.tanh(dist / 48) : 0;
    const nubX = anchorX + (dist > 0 ? (dx / dist) * nubDist : 0);
    const nubY = anchorY + (dist > 0 ? (dy / dist) * nubDist : 0);
    tpOverlay = {
      anchorX,
      anchorY,
      nubX,
      nubY,
      tetherLen: dist,
      tetherAngle: Math.atan2(dy, dx),
      deflection: snap.deflection,
    };
  }

  function stopTrackPointLoop() {
    if (tpRafId) {
      cancelAnimationFrame(tpRafId);
      tpRafId = 0;
    }
    tpLastTime = 0;
    tpOverlay = null;
  }

  function cancelTrackPoint() {
    const wasActive = trackPoint.isActive;
    stopTrackPointLoop();
    trackPoint.cancel();
    primaryTouchActive = false;
    if (wasActive && viewportEl && !alternate) {
      followBottom = isAtBottom(
        viewportEl.scrollTop,
        viewportEl.scrollHeight,
        viewportEl.clientHeight,
      );
    }
  }

  function startTrackPointLoop() {
    if (tpRafId) return;
    tpLastTime = performance.now();
    const tickFrame = (now: number) => {
      tpRafId = 0;
      if (!trackPoint.isActive || !viewportEl || !snapshot) {
        stopTrackPointLoop();
        primaryTouchActive = false;
        return;
      }
      const dtSec = Math.max(0, (now - tpLastTime) / 1000);
      tpLastTime = now;

      if (snapshot.alternate) {
        if (!ready) {
          cancelTrackPoint();
          return;
        }
        const step = trackPoint.stepAlternate(dtSec);
        if (step) {
          const origin =
            trackPoint.origin ??
            (() => {
              const snap = trackPoint.snapshot();
              const rect = activeGridRect();
              return snap && rect
                ? pointToCell(snap.anchorX, snap.anchorY, rect, snapshot.cols, snapshot.rows)
                : null;
            })();
          if (origin) {
            const cx = Math.max(0, Math.min(snapshot.cols - 1, origin.x));
            const cy = Math.max(0, Math.min(snapshot.rows - 1, origin.y));
            for (let i = 0; i < step.count; i++) {
              session.wheel(epoch, step.deltaY, cx, cy, { dropIfSaturated: true });
            }
          }
        }
      } else {
        const rowH = cellSize?.height ?? fontSize * ROW_HEIGHT_RATIO;
        const deltaPx = trackPoint.stepPrimary(dtSec, rowH);
        if (deltaPx !== 0) {
          const maxScrollTop = Math.max(0, viewportEl.scrollHeight - viewportEl.clientHeight);
          const nextTop = Math.max(0, Math.min(maxScrollTop, viewportEl.scrollTop + deltaPx));
          if (nextTop !== viewportEl.scrollTop) {
            viewportEl.scrollTop = nextTop;
          }
          followBottom = isAtBottom(
            viewportEl.scrollTop,
            viewportEl.scrollHeight,
            viewportEl.clientHeight,
          );
        }
      }

      if (trackPoint.isActive) {
        tpRafId = requestAnimationFrame(tickFrame);
      }
    };
    tpRafId = requestAnimationFrame(tickFrame);
  }

  function emitWheel(deltaY: -1 | 1, clientX: number, clientY: number) {
    if (!ready || !snapshot) return;
    const rect = activeGridRect();
    if (!rect) return;
    const cell = pointToCell(clientX, clientY, rect, snapshot.cols, snapshot.rows);
    if (!cell) return;
    session.wheel(epoch, deltaY, cell.x, cell.y);
  }

  // Mount session renderer once per epoch instance (keyed in App) and clean up on unmount.
  onMount(() => {
    if (!hostEl || !viewportEl) return;

    const mountSession = session;
    const mountEpoch = epoch;
    const vp = viewportEl;

    resetInputEl();
    lastClientHeight = vp.clientHeight;

    let disposed = false;
    let hasRendered = false;

    const render = async (frame: Frame): Promise<void> => {
      if (disposed) return;

      const prevSnap = snapshot;
      const wasAlternate = prevSnap?.alternate ?? false;
      const savedScrollTop = vp.scrollTop;
      const startBottomSeq = scrollToBottomSeq;
      const keepBottomFromShrink = shouldKeepBottomOnResize(
        followBottom,
        lastClientHeight,
        vp.clientHeight,
      );
      const wasAtBottom =
        !hasRendered ||
        keepBottomFromShrink ||
        isAtBottom(savedScrollTop, vp.scrollHeight, vp.clientHeight);

      const nextSnap = decodeSnapshot(frame);
      snapshot = nextSnap;
      await tick();
      if (disposed) return;

      hasRendered = true;
      const explicitBottomSnap = scrollToBottomSeq !== startBottomSeq;
      const effectiveWasAtBottom = wasAtBottom || explicitBottomSnap;
      const rowH = cellSize?.height ?? fontSize * ROW_HEIGHT_RATIO;
      const needHistoryAnchor =
        !effectiveWasAtBottom && !wasAlternate && !nextSnap.alternate && prevSnap !== null;

      const nextScrollTop = computeScrollUpdate({
        wasAtBottom,
        wasAlternate,
        isAlternate: nextSnap.alternate,
        hasRendered: prevSnap !== null,
        explicitBottomSnap,
        touchActive: primaryTouchActive,
        savedScrollTop,
        liveScrollTop: vp.scrollTop,
        nextScrollHeight: vp.scrollHeight,
        clientHeight: vp.clientHeight,
        rowHeight: rowH,
        prevLines: needHistoryAnchor ? snapshotLineTexts(prevSnap) : [],
        nextLines: needHistoryAnchor ? snapshotLineTexts(nextSnap) : [],
      });

      if (nextScrollTop !== null) {
        vp.scrollTop = nextScrollTop;
      }
      lastClientHeight = vp.clientHeight;
      if (!primaryTouchActive || explicitBottomSnap || nextSnap.alternate) {
        followBottom = nextSnap.alternate
          ? true
          : isAtBottom(vp.scrollTop, vp.scrollHeight, vp.clientHeight);
      }
    };

    const unmountSession = mountSession.mount(mountEpoch, render);

    let rafId = 0;
    const scheduleMeasure = () => {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        if (!disposed) measureAndReportLayout();
      });
    };

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length === 1) {
        const t = e.touches[0];
        let originCell: { x: number; y: number } | null = null;
        if (snapshot?.alternate) {
          const rect = activeGridRect();
          if (rect) {
            originCell = pointToCell(t.clientX, t.clientY, rect, snapshot.cols, snapshot.rows);
          }
        }
        suppressNextClick = false;
        lastTapWasScroll = false;
        trackPoint.start(t.identifier, t.clientX, t.clientY, 1, originCell);
      } else {
        stopTrackPointLoop();
        primaryTouchActive = false;
        trackPoint.start(-1, 0, 0, e.touches.length, null);
        suppressNextClick = true;
        lastTapWasScroll = true;
      }
    };

    const onTouchMove = (e: TouchEvent) => {
      if (e.touches.length !== 1) {
        stopTrackPointLoop();
        primaryTouchActive = false;
        trackPoint.move(-1, 0, 0, e.touches.length, () => false);
        suppressNextClick = true;
        lastTapWasScroll = true;
        return;
      }
      const t = e.touches[0];
      const wasActive = trackPoint.isActive;
      const action = trackPoint.move(t.identifier, t.clientX, t.clientY, 1, (dx, dy) => {
        if (!wasActive && !fitting && !e.cancelable) return true;
        return canNativePan(dx, dy);
      });
      if (action === 'active') {
        if (e.cancelable) e.preventDefault();
        suppressNextClick = true;
        lastTapWasScroll = true;
        if (!snapshot?.alternate) {
          primaryTouchActive = true;
        }
        updateTrackPointOverlay();
        startTrackPointLoop();
      } else if (action === 'native' || action === 'cancel') {
        stopTrackPointLoop();
        primaryTouchActive = false;
        suppressNextClick = true;
        lastTapWasScroll = true;
      }
    };

    const onTouchEnd = (e: TouchEvent) => {
      const wasActive = trackPoint.isActive;
      if (e.touches.length === 0) primaryTouchActive = false;
      stopTrackPointLoop();
      const { wasDrag } = trackPoint.end(e.touches.length);
      if (wasDrag) {
        suppressNextClick = true;
        lastTapWasScroll = true;
      }
      if (wasActive && !snapshot?.alternate) {
        followBottom = isAtBottom(vp.scrollTop, vp.scrollHeight, vp.clientHeight);
      }
    };

    const onTouchCancel = () => {
      cancelTrackPoint();
      suppressNextClick = true;
      lastTapWasScroll = true;
    };

    const onWindowBlur = () => cancelTrackPoint();
    const onPageHide = () => cancelTrackPoint();
    const onVisibilityChange = () => {
      if (document.hidden) cancelTrackPoint();
    };

    vp.addEventListener('touchstart', onTouchStart, { passive: true });
    vp.addEventListener('touchmove', onTouchMove, { passive: false });
    vp.addEventListener('touchend', onTouchEnd, { passive: true });
    vp.addEventListener('touchcancel', onTouchCancel, { passive: true });
    window.addEventListener('blur', onWindowBlur);
    window.addEventListener('pagehide', onPageHide);
    document.addEventListener('visibilitychange', onVisibilityChange);

    const ro = new ResizeObserver(scheduleMeasure);
    ro.observe(vp);
    scheduleMeasure();
    document.fonts?.ready.then(() => {
      if (!disposed) scheduleMeasure();
    });

    return () => {
      disposed = true;
      cancelTrackPoint();
      if (rafId) cancelAnimationFrame(rafId);
      vp.removeEventListener('touchstart', onTouchStart);
      vp.removeEventListener('touchmove', onTouchMove);
      vp.removeEventListener('touchend', onTouchEnd);
      vp.removeEventListener('touchcancel', onTouchCancel);
      window.removeEventListener('blur', onWindowBlur);
      window.removeEventListener('pagehide', onPageHide);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      ro.disconnect();
      unmountSession();
    };
  });

  // Cancel active TrackPoint on screen mode changes, and attach desktop wheel in alternate screen.
  $effect(() => {
    const vp = viewportEl;
    const isAlternate = alternate;
    cancelTrackPoint();
    if (!vp || !isAlternate) return;

    const onAlternateWheel = (e: WheelEvent) => {
      if (!ready || e.deltaY === 0) return;
      if (!fitting) {
        if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
        const maxScrollTop = Math.max(0, vp.scrollHeight - vp.clientHeight);
        if (e.deltaY < 0 && vp.scrollTop > 0) return;
        if (e.deltaY > 0 && vp.scrollTop < maxScrollTop - 1) return;
      }
      e.preventDefault();
      emitWheel(e.deltaY > 0 ? 1 : -1, e.clientX, e.clientY);
    };

    vp.addEventListener('wheel', onAlternateWheel, { passive: false });
    return () => {
      cancelTrackPoint();
      vp.removeEventListener('wheel', onAlternateWheel);
    };
  });

  // Re-measure cell metrics and report layout whenever fontSize changes.
  $effect(() => {
    void fontSize;
    requestAnimationFrame(() => {
      measureAndReportLayout();
    });
  });

  // Reset pan offsets when returning to fitted mode or switching screen mode.
  $effect(() => {
    const vp = viewportEl;
    const isAlternate = alternate;
    if (!fitting || !vp) return;
    if (vp.scrollLeft !== 0) vp.scrollLeft = 0;
    if (isAlternate) {
      if (vp.scrollTop !== 0) vp.scrollTop = 0;
    } else if (
      followBottom &&
      !primaryTouchActive &&
      !isAtBottom(vp.scrollTop, vp.scrollHeight, vp.clientHeight, 1)
    ) {
      vp.scrollTop = vp.scrollHeight;
    }
  });

  // Blur active input and cancel active TrackPoint when terminal becomes unready; clear transient submitError on ready.
  let wasReady = false;
  $effect(() => {
    const nextReady = isReady;
    if (!nextReady) {
      cancelTrackPoint();
      if (keyboardOpen) {
        if (mode === 'compose') {
          composerRef?.blur();
        } else if (inputEl) {
          inputEl.blur();
        }
      }
    }
    if (nextReady && !wasReady) {
      submitError = '';
    }
    wasReady = nextReady;
  });
</script>

<div class="terminal-root" style:--rex-font-family={TERMINAL_FONT_FAMILY}>
  <div class="viewport-frame">
    <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
    <div
      class={['viewport', snapshot?.alternate && 'alternate', !fitting && 'pan']}
      bind:this={viewportEl}
      onscroll={handleViewportScroll}
      onpointerdown={handlePointerDown}
      onpointermove={handlePointerMove}
      onpointerup={handlePointerUp}
      onpointercancel={handlePointerCancel}
      onclick={handleViewportClick}
    >
      <span
        class="cell-probe"
        aria-hidden="true"
        style:font-size="{fontSize}px"
        bind:this={probeEl}
      >{CELL_PROBE_TEXT}</span>

      <div class="grid-host" bind:this={hostEl}>
        {#if snapshot}
          <Grid {snapshot} {fontSize} cellWidth={cellSize?.width ?? null} />
        {/if}
      </div>

      {#if mode === 'direct'}
        <textarea
          class="input-proxy"
          bind:this={inputEl}
          rows="1"
          autocapitalize="off"
          autocomplete="off"
          autocorrect="off"
          spellcheck="false"
          enterkeyhint="send"
          aria-label="Terminal input"
          disabled={!ready}
          onfocus={() => (keyboardOpen = true)}
          onblur={() => (keyboardOpen = false)}
          onkeydown={handleKeyDown}
          oncompositionstart={handleCompositionStart}
          oncompositionend={handleCompositionEnd}
          oninput={handleInput}
          onpaste={handlePaste}
        ></textarea>
      {/if}
    </div>

    {#if tpOverlay}
      <div
        class="trackpoint"
        aria-hidden="true"
        data-direction={tpOverlay.deflection < 0 ? 'up' : tpOverlay.deflection > 0 ? 'down' : 'neutral'}
      >
        <div
          class="trackpoint-ring"
          style:transform="translate3d({tpOverlay.anchorX}px, {tpOverlay.anchorY}px, 0)"
        >
          <span class="trackpoint-center"></span>
        </div>
        {#if tpOverlay.tetherLen > 1}
          <div
            class="trackpoint-tether"
            style:width="{tpOverlay.tetherLen}px"
            style:transform="translate3d({tpOverlay.anchorX}px, {tpOverlay.anchorY}px, 0) rotate({tpOverlay.tetherAngle}rad)"
          ></div>
        {/if}
        <div
          class={['trackpoint-nub', tpOverlay.deflection === 0 && 'neutral']}
          style:transform="translate3d({tpOverlay.nubX}px, {tpOverlay.nubY}px, 0)"
          style:--tp-intensity={Math.abs(tpOverlay.deflection)}
        ></div>
      </div>
    {/if}
  </div>

  {#if mode === 'compose'}
    <Composer
      bind:this={composerRef}
      bind:draft
      {ready}
      {tooLarge}
      error={submitError}
      {ctrl}
      {alt}
      onDraftEdit={() => {
        if (submitError) submitError = '';
      }}
      onSend={submitDraft}
      onSubmitEnter={submitFromEnter}
      onRemoteKey={handleComposeRemoteKey}
      onFocusChange={(focused) => (keyboardOpen = focused)}
    />
  {/if}

  <KeyBar
    disabled={!ready}
    {mode}
    {ctrl}
    {alt}
    {keyboardOpen}
    onKey={handleKeyBarKey}
    onToggleMode={toggleMode}
    onToggleCtrl={() => (ctrl = !ctrl)}
    onToggleAlt={() => (alt = !alt)}
    onToggleKeyboard={toggleKeyboard}
  />
</div>

<style>
  .terminal-root {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    background: var(--bg, #101215);
    overflow: hidden;
  }

  .viewport-frame {
    flex: 1;
    min-height: 0;
    position: relative;
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }

  .viewport {
    flex: 1;
    min-height: 0;
    position: relative;
    overflow-x: hidden;
    overflow-y: auto;
    padding: 6px max(8px, env(safe-area-inset-right)) 4px max(8px, env(safe-area-inset-left));
    background: var(--bg, #101215);
    touch-action: pinch-zoom;
    overscroll-behavior: contain;
    -webkit-overflow-scrolling: touch;
  }

  .viewport.alternate {
    overflow-x: hidden;
    overflow-y: hidden;
    touch-action: pinch-zoom;
  }

  .viewport.pan {
    overflow: auto;
    touch-action: pan-x pinch-zoom;
  }

  .viewport.alternate.pan {
    overflow: auto;
    touch-action: pan-x pan-y pinch-zoom;
  }

  .trackpoint {
    position: absolute;
    inset: 0;
    pointer-events: none;
    user-select: none;
    -webkit-user-select: none;
    overflow: hidden;
    z-index: 20;
  }

  .trackpoint-ring {
    position: absolute;
    top: -28px;
    left: -28px;
    width: 56px;
    height: 56px;
    border-radius: 50%;
    border: 1.5px solid rgba(235, 68, 68, 0.34);
    background: radial-gradient(
      circle,
      rgba(235, 68, 68, 0.05) 0%,
      rgba(235, 68, 68, 0.13) 100%
    );
    box-shadow: 0 0 18px rgba(0, 0, 0, 0.25);
    display: flex;
    align-items: center;
    justify-content: center;
    will-change: transform;
  }

  .trackpoint-center {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: rgba(255, 196, 196, 0.45);
  }

  .trackpoint-tether {
    position: absolute;
    top: -1px;
    left: 0;
    height: 2px;
    border-radius: 999px;
    transform-origin: 0 50%;
    background: linear-gradient(
      90deg,
      rgba(235, 68, 68, 0.16) 0%,
      rgba(244, 92, 92, 0.58) 100%
    );
    will-change: transform, width;
  }

  .trackpoint-nub {
    position: absolute;
    top: -13px;
    left: -13px;
    width: 26px;
    height: 26px;
    border-radius: 50%;
    background: radial-gradient(
      circle at 35% 32%,
      rgba(255, 138, 138, 0.72) 0%,
      rgba(220, 38, 38, 0.62) 55%,
      rgba(153, 27, 27, 0.68) 100%
    );
    border: 1px solid rgba(255, 180, 180, 0.38);
    box-shadow:
      0 0 calc(10px + var(--tp-intensity, 0) * 10px) rgba(220, 38, 38, 0.42),
      inset 0 1px 2px rgba(255, 255, 255, 0.25);
    will-change: transform;
  }

  .trackpoint-nub.neutral {
    opacity: 0.62;
  }

  .cell-probe {
    position: absolute;
    top: 0;
    left: 0;
    height: 0;
    overflow: hidden;
    visibility: hidden;
    pointer-events: none;
    user-select: none;
    -webkit-user-select: none;
    white-space: pre;
    font-family: var(--rex-font-family, ui-monospace, 'SFMono-Regular', Menlo, Monaco, Consolas, monospace);
    font-variant-ligatures: none;
    font-kerning: none;
    font-feature-settings: 'liga' 0, 'calt' 0;
  }

  .grid-host {
    width: max-content;
    min-width: 100%;
  }

  /* 16px font prevents iOS Safari from auto-zooming on focus. */
  .input-proxy {
    position: fixed;
    left: 0;
    bottom: 0;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: 0;
    border: 0;
    opacity: 0;
    font-size: 16px;
    line-height: 1;
    resize: none;
    overflow: hidden;
    pointer-events: none;
    background: transparent;
    color: transparent;
    caret-color: transparent;
  }
</style>

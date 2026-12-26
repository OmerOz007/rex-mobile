<script lang="ts">
  import { onMount } from 'svelte';
  import type { Item, Target } from './lib/rex';
  import { Session, type State } from './lib/session';
  import SessionPicker from './SessionPicker.svelte';
  import Terminal from './Terminal.svelte';

  const MIN_FONT = 10;
  const MAX_FONT = 24;
  const DEFAULT_FONT = 14;

  let appState = $state<State>({
    phase: 'offline',
    message: '',
    items: [],
    selected: null,
    epoch: 0,
    ready: false,
    fitting: false,
    uncertain: false,
  });

  const session = new Session((next) => {
    const epochChanged = next.epoch !== appState.epoch;
    appState = next;
    if (next.selected === null || epochChanged) {
      closeOverlays();
    }
  });

  let fontSize = $state(DEFAULT_FONT);
  let menuOpen = $state(false);
  let pasteOpen = $state(false);
  let pasteEpoch = $state<number | null>(null);
  let pasteText = $state('');
  let pasteError = $state('');
  let terminalRef = $state.raw<ReturnType<typeof Terminal> | null>(null);

  let vpHeight = $state<number | null>(null);
  let vpTop = $state(0);
  let zoomed = $state(false);
  let isFullscreen = $state(false);
  let fullscreenError = $state('');
  let fullscreenErrorTimer: ReturnType<typeof setTimeout> | null = null;

  interface FullscreenDoc extends Document {
    webkitFullscreenElement?: Element | null;
    webkitFullscreenEnabled?: boolean;
    webkitExitFullscreen?: () => Promise<void> | void;
  }

  interface FullscreenEl extends HTMLElement {
    webkitRequestFullscreen?: () => Promise<void> | void;
  }

  function getFullscreenElement(): Element | null {
    if (typeof document === 'undefined') return null;
    const doc = document as FullscreenDoc;
    return doc.fullscreenElement ?? doc.webkitFullscreenElement ?? null;
  }

  function clearFullscreenError(): void {
    fullscreenError = '';
    if (fullscreenErrorTimer !== null) {
      clearTimeout(fullscreenErrorTimer);
      fullscreenErrorTimer = null;
    }
  }

  function showFullscreenError(msg: string): void {
    clearFullscreenError();
    fullscreenError = msg;
    fullscreenErrorTimer = setTimeout(() => {
      fullscreenError = '';
      fullscreenErrorTimer = null;
    }, 4000);
  }

  async function toggleFullscreen(): Promise<void> {
    if (typeof document === 'undefined') return;
    clearFullscreenError();
    const doc = document as FullscreenDoc;
    const root = document.documentElement as FullscreenEl;
    try {
      if (getFullscreenElement()) {
        if (typeof doc.exitFullscreen === 'function') {
          await doc.exitFullscreen();
        } else if (typeof doc.webkitExitFullscreen === 'function') {
          await doc.webkitExitFullscreen();
        } else {
          showFullscreenError('Fullscreen exit is not supported in this browser.');
        }
      } else {
        const enabled = doc.fullscreenEnabled ?? doc.webkitFullscreenEnabled ?? true;
        if (!enabled) {
          showFullscreenError('Fullscreen is not available in this browser.');
          return;
        }
        if (typeof root.requestFullscreen === 'function') {
          await root.requestFullscreen();
        } else if (typeof root.webkitRequestFullscreen === 'function') {
          await root.webkitRequestFullscreen();
        } else {
          showFullscreenError('Fullscreen is not supported in this browser.');
        }
      }
    } catch {
      isFullscreen = Boolean(getFullscreenElement());
      showFullscreenError('Could not toggle fullscreen.');
    }
  }

  function sameTarget(a: Target | null, b: Target | null): boolean {
    if (!a || !b) return false;
    return (
      a.hostId === b.hostId &&
      a.sessionId === b.sessionId &&
      a.windowId === b.windowId &&
      a.blockId === b.blockId
    );
  }

  let selectedItem = $derived<Item | null>(
    appState.selected
      ? (appState.items.find((item) => sameTarget(item, appState.selected)) ?? null)
      : null,
  );

  let activeTitle = $derived(
    selectedItem?.title.trim() ||
      selectedItem?.blockLabel.trim() ||
      selectedItem?.windowLabel.trim() ||
      'Terminal',
  );

  let showFit = $derived(
    appState.selected !== null && appState.phase === 'online' && !appState.fitting,
  );

  let canPaste = $derived(
    appState.selected !== null && appState.phase === 'online' && appState.ready,
  );

  let statusLabel = $derived.by(() => {
    if (appState.phase === 'online') return 'Online';
    if (appState.phase === 'connecting') return 'Connecting';
    if (appState.phase === 'error') return 'Error';
    return 'Offline';
  });

  let shellStyle = $derived.by(() => {
    const parts: string[] = [];
    if (vpHeight !== null) {
      parts.push(`height:${vpHeight}px`);
    }
    if (!zoomed && vpTop !== 0) {
      parts.push(`transform:translateY(${vpTop}px)`);
    }
    return parts.join(';');
  });

  function closeOverlays(): void {
    menuOpen = false;
    pasteOpen = false;
    pasteEpoch = null;
    pasteText = '';
    pasteError = '';
  }

  function handleSelect(target: Target): void {
    closeOverlays();
    session.select(target);
  }

  function handleBack(): void {
    closeOverlays();
    session.select(null);
  }

  function handleFit(): void {
    closeOverlays();
    session.fit(appState.epoch);
  }

  function adjustFont(delta: number): void {
    fontSize = Math.min(MAX_FONT, Math.max(MIN_FONT, fontSize + delta));
  }

  async function handlePasteClick(): Promise<void> {
    if (!canPaste) return;
    const epoch = appState.epoch;
    pasteError = '';
    if (typeof navigator !== 'undefined' && navigator.clipboard?.readText) {
      try {
        const text = await navigator.clipboard.readText();
        if (appState.epoch !== epoch || !canPaste) {
          return;
        }
        if (text) {
          if (terminalRef) {
            terminalRef.paste(epoch, text);
          }
          closeOverlays();
          return;
        }
      } catch {
        if (appState.epoch !== epoch || !canPaste) {
          return;
        }
        // Fall through to manual paste box on browsers blocking clipboard.readText.
      }
    }
    if (appState.epoch !== epoch || !canPaste) return;
    menuOpen = false;
    pasteEpoch = epoch;
    pasteText = '';
    pasteOpen = true;
  }

  function submitPaste(): void {
    if (!pasteText) {
      pasteError = 'Paste text first.';
      return;
    }
    if (pasteEpoch === null || pasteEpoch !== appState.epoch) {
      closeOverlays();
      return;
    }
    if (!canPaste) {
      pasteError = 'Terminal is not ready yet.';
      return;
    }
    if (terminalRef) {
      terminalRef.paste(pasteEpoch, pasteText);
    }
    closeOverlays();
  }

  function handleDisconnect(): void {
    closeOverlays();
    session.disconnect();
  }

  function handleRetry(): void {
    closeOverlays();
    session.retry();
  }

  function handleWindowKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      if (menuOpen || pasteOpen) {
        event.preventDefault();
        closeOverlays();
      } else if (fullscreenError) {
        clearFullscreenError();
      }
    }
  }

  onMount(() => {
    let rafId = 0;

    const syncViewport = (): void => {
      rafId = 0;
      const vv = window.visualViewport;
      if (!vv) {
        zoomed = false;
        vpHeight = Math.round(window.innerHeight);
        vpTop = 0;
        return;
      }
      if (vv.scale > 1.01) {
        zoomed = true;
        vpTop = 0;
        return;
      }
      zoomed = false;
      const nextHeight = Math.round(vv.height);
      const nextTop = Math.round(vv.pageTop ?? vv.offsetTop ?? 0);
      if (nextHeight > 0) vpHeight = nextHeight;
      vpTop = nextTop >= 0 ? nextTop : 0;
    };

    const scheduleViewport = (): void => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(syncViewport);
    };

    const onVisibility = (): void => {
      if (document.visibilityState === 'hidden') {
        session.hide();
      } else {
        session.show();
        scheduleViewport();
      }
    };

    const onPageHide = (): void => {
      session.hide();
    };

    const onPageShow = (): void => {
      if (document.visibilityState !== 'hidden') {
        session.show();
        scheduleViewport();
      }
    };

    const onFullscreenChange = (): void => {
      isFullscreen = Boolean(getFullscreenElement());
      clearFullscreenError();
      scheduleViewport();
    };

    const onFullscreenError = (): void => {
      isFullscreen = Boolean(getFullscreenElement());
      showFullscreenError('Could not toggle fullscreen.');
      scheduleViewport();
    };

    isFullscreen = Boolean(getFullscreenElement());
    syncViewport();
    session.start();

    document.addEventListener('visibilitychange', onVisibility);
    document.addEventListener('fullscreenchange', onFullscreenChange);
    document.addEventListener('webkitfullscreenchange', onFullscreenChange);
    document.addEventListener('fullscreenerror', onFullscreenError);
    document.addEventListener('webkitfullscreenerror', onFullscreenError);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', onPageShow);
    window.addEventListener('resize', scheduleViewport);
    window.addEventListener('keydown', handleWindowKeydown);
    window.visualViewport?.addEventListener('resize', scheduleViewport);
    window.visualViewport?.addEventListener('scroll', scheduleViewport);

    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      clearFullscreenError();
      document.removeEventListener('visibilitychange', onVisibility);
      document.removeEventListener('fullscreenchange', onFullscreenChange);
      document.removeEventListener('webkitfullscreenchange', onFullscreenChange);
      document.removeEventListener('fullscreenerror', onFullscreenError);
      document.removeEventListener('webkitfullscreenerror', onFullscreenError);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('pageshow', onPageShow);
      window.removeEventListener('resize', scheduleViewport);
      window.removeEventListener('keydown', handleWindowKeydown);
      window.visualViewport?.removeEventListener('resize', scheduleViewport);
      window.visualViewport?.removeEventListener('scroll', scheduleViewport);
      session.stop();
    };
  });
</script>

{#snippet fullscreenButton()}
  <button
    type="button"
    class="hdr-icon"
    data-testid="fullscreen-toggle"
    aria-label={isFullscreen ? 'Exit fullscreen' : 'Enter fullscreen'}
    aria-pressed={isFullscreen}
    title={isFullscreen ? 'Exit fullscreen' : 'Enter fullscreen'}
    onclick={toggleFullscreen}
  >
    {#if isFullscreen}
      <svg class="fs-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M8 3v3a2 2 0 0 1-2 2H3" />
        <path d="M21 8h-3a2 2 0 0 1-2-2V3" />
        <path d="M3 16h3a2 2 0 0 1 2 2v3" />
        <path d="M16 21v-3a2 2 0 0 1 2-2h3" />
      </svg>
    {:else}
      <svg class="fs-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M3 8V5a2 2 0 0 1 2-2h3" />
        <path d="M16 3h3a2 2 0 0 1 2 2v3" />
        <path d="M21 16v3a2 2 0 0 1-2 2h-3" />
        <path d="M8 21H5a2 2 0 0 1-2-2v-3" />
      </svg>
    {/if}
  </button>
{/snippet}

<div class="shell" style={shellStyle}>
  <header class="header">
    {#if appState.selected === null}
      <div class="header-left">
        <span class="brand">Rex</span>
        <span class="status-pill" data-phase={appState.phase}>
          <span class="dot" aria-hidden="true"></span>
          <span>{statusLabel}</span>
        </span>
      </div>
      <div class="header-right">
        {#if appState.phase === 'online'}
          <button type="button" class="hdr-btn" onclick={() => session.select(null)}>Refresh</button>
        {:else if appState.phase === 'offline' || appState.phase === 'error'}
          <button type="button" class="hdr-btn accent" onclick={handleRetry}>Reconnect</button>
        {/if}
        {@render fullscreenButton()}
      </div>
    {:else}
      <button type="button" class="hdr-icon" aria-label="Sessions" onclick={handleBack}>
        ←
      </button>

      <div class="title-wrap">
        <span
          class="dot"
          data-phase={appState.phase}
          role="img"
          aria-label={`Status: ${statusLabel}`}
        ></span>
        <span class="title">{activeTitle}</span>
        {#if appState.phase !== 'online'}
          <span class="title-status">{statusLabel}</span>
        {/if}
      </div>

      <div class="header-right">
        {#if showFit}
          <button type="button" class="hdr-btn accent" onclick={handleFit}>Fit</button>
        {/if}
        {@render fullscreenButton()}
        <button
          type="button"
          class="hdr-icon"
          aria-label="Menu"
          aria-expanded={menuOpen}
          aria-haspopup="menu"
          onclick={() => {
            pasteOpen = false;
            menuOpen = !menuOpen;
          }}
        >
          ⋮
        </button>
      </div>
    {/if}
  </header>

  {#if fullscreenError}
    <div class="fs-error" data-testid="fullscreen-error" role="alert">
      <span class="overlay-text">{fullscreenError}</span>
      <button type="button" class="mini-btn" onclick={clearFullscreenError}>Dismiss</button>
    </div>
  {/if}

  {#if appState.selected === null}
    <SessionPicker
      items={appState.items}
      phase={appState.phase}
      message={appState.message}
      onSelect={handleSelect}
      onRetry={handleRetry}
    />
  {:else}
    <main class="stage">
      {#key appState.epoch}
        <Terminal
          bind:this={terminalRef}
          {session}
          epoch={appState.epoch}
          ready={appState.ready}
          fitting={appState.fitting}
          {fontSize}
        />
      {/key}

      {#if appState.uncertain}
        <div class="overlay-bar warn" role="alert">
          <span class="overlay-text">
            Last input may not have been delivered. Check the screen before retyping.
          </span>
          <button type="button" class="mini-btn" onclick={() => session.dismissWarning()}>
            Dismiss
          </button>
        </div>
      {:else if appState.phase === 'offline' || appState.phase === 'error'}
        <div class={['overlay-bar', appState.phase === 'error' && 'error']} role="status">
          <span class="overlay-text">
            {appState.message || (appState.phase === 'error' ? 'Connection error' : 'Disconnected')}
          </span>
          <div class="overlay-actions">
            <button type="button" class="mini-btn accent" onclick={handleRetry}>Reconnect</button>
            <button type="button" class="mini-btn" onclick={handleBack}>Sessions</button>
          </div>
        </div>
      {:else if appState.phase === 'online' && !appState.ready && appState.message}
        <div class="overlay-bar error" role="alert">
          <span class="overlay-text">{appState.message}</span>
          <div class="overlay-actions">
            <button type="button" class="mini-btn accent" onclick={handleRetry}>Retry</button>
            <button type="button" class="mini-btn" onclick={handleBack}>Sessions</button>
          </div>
        </div>
      {:else if appState.phase === 'online' && appState.message && appState.ready}
        <div class="overlay-bar" role="status">
          <span class="overlay-text">{appState.message}</span>
        </div>
      {/if}

      {#if !appState.ready && (appState.phase === 'connecting' || (appState.phase === 'online' && !appState.message))}
        <div class="loading-pill" aria-live="polite">
          {appState.phase === 'connecting' ? appState.message || 'Connecting…' : 'Loading screen…'}
        </div>
      {/if}
    </main>
  {/if}

  {#if menuOpen}
    <button
      type="button"
      class="backdrop"
      aria-label="Close menu"
      onclick={closeOverlays}
    ></button>
    <div class="menu" role="menu">
      <div class="menu-row">
        <span class="menu-label">Font size</span>
        <div class="stepper">
          <button
            type="button"
            class="step-btn"
            aria-label="Decrease font size"
            disabled={fontSize <= MIN_FONT}
            onclick={() => adjustFont(-1)}
          >
            −
          </button>
          <span class="step-val">{fontSize}px</span>
          <button
            type="button"
            class="step-btn"
            aria-label="Increase font size"
            disabled={fontSize >= MAX_FONT}
            onclick={() => adjustFont(1)}
          >
            +
          </button>
        </div>
      </div>

      <button
        type="button"
        class="menu-item"
        role="menuitem"
        disabled={!canPaste}
        onclick={handlePasteClick}
      >
        Paste
      </button>

      {#if appState.phase === 'online' || appState.phase === 'connecting'}
        <button type="button" class="menu-item danger" role="menuitem" onclick={handleDisconnect}>
          Disconnect
        </button>
      {:else}
        <button type="button" class="menu-item accent" role="menuitem" onclick={handleRetry}>
          Reconnect
        </button>
      {/if}
    </div>
  {/if}

  {#if pasteOpen}
    <button
      type="button"
      class="backdrop"
      aria-label="Close paste dialog"
      onclick={closeOverlays}
    ></button>
    <div class="paste-sheet" role="dialog" aria-label="Paste text">
      <label class="paste-label" for="rex-paste-input">Paste into terminal</label>
      <textarea
        id="rex-paste-input"
        class="paste-input"
        rows="4"
        placeholder="Long-press and paste text here…"
        bind:value={pasteText}
      ></textarea>
      {#if pasteError}
        <p class="paste-error">{pasteError}</p>
      {/if}
      <div class="paste-actions">
        <button type="button" class="mini-btn" onclick={closeOverlays}>Cancel</button>
        <button
          type="button"
          class="mini-btn accent"
          disabled={!pasteText || !canPaste || pasteEpoch !== appState.epoch}
          onclick={submitPaste}
        >
          Send paste
        </button>
      </div>
    </div>
  {/if}
</div>

<style>
  :global(:root) {
    --bg: #101215;
    --panel: #191c21;
    --ink: #f0f3f6;
    --muted: #a5afba;
    --line: #30363d;
    --accent: #79dfbe;
  }

  :global(*) {
    box-sizing: border-box;
  }

  :global(html),
  :global(body),
  :global(#app) {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    background: var(--bg);
    color: var(--ink);
    font-family: system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
    -webkit-font-smoothing: antialiased;
  }

  :global(html:fullscreen),
  :global(html:-webkit-full-screen) {
    width: 100%;
    height: 100%;
    background: var(--bg);
  }

  .fs-icon {
    width: 17px;
    height: 17px;
    display: block;
  }

  .fs-error {
    position: absolute;
    top: calc(52px + env(safe-area-inset-top, 0px));
    left: 8px;
    right: 8px;
    max-width: 440px;
    margin: 0 auto;
    z-index: 25;
    padding: 10px 12px;
    border-radius: 10px;
    background: rgba(25, 28, 33, 0.96);
    border: 1px solid #e06c75;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    font-size: 13px;
    box-shadow: 0 6px 20px rgba(0, 0, 0, 0.45);
  }

  .shell {
    position: relative;
    width: 100%;
    height: 100dvh;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    background: var(--bg);
    color: var(--ink);
  }

  .header {
    flex: 0 0 auto;
    height: calc(44px + env(safe-area-inset-top, 0px));
    padding: env(safe-area-inset-top, 0px) calc(8px + env(safe-area-inset-right, 0px)) 0
      calc(8px + env(safe-area-inset-left, 0px));
    background: var(--panel);
    border-bottom: 1px solid var(--line);
    display: flex;
    align-items: center;
    gap: 6px;
    user-select: none;
  }

  .header-left {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
    flex: 1;
    padding-left: 6px;
  }

  .header-right {
    display: flex;
    align-items: center;
    gap: 4px;
    flex-shrink: 0;
  }

  .brand {
    font-size: 16px;
    font-weight: 700;
    letter-spacing: -0.01em;
    color: var(--ink);
  }

  .status-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 12px;
    color: var(--muted);
  }

  .title-wrap {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .title {
    font-size: 14px;
    font-weight: 600;
    color: var(--ink);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .title-status {
    font-size: 12px;
    color: var(--muted);
    flex-shrink: 0;
  }

  .dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    flex-shrink: 0;
    background: var(--muted);
  }

  [data-phase='online'] .dot,
  .dot[data-phase='online'] {
    background: var(--accent);
  }

  [data-phase='connecting'] .dot,
  .dot[data-phase='connecting'] {
    background: #e5b567;
  }

  [data-phase='error'] .dot,
  .dot[data-phase='error'] {
    background: #e06c75;
  }

  .hdr-icon,
  .hdr-btn {
    height: 36px;
    border-radius: 8px;
    border: 1px solid transparent;
    background: transparent;
    color: var(--ink);
    font: inherit;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    -webkit-tap-highlight-color: transparent;
  }

  .hdr-icon {
    width: 36px;
    font-size: 18px;
    line-height: 1;
  }

  .hdr-btn {
    padding: 0 10px;
    font-size: 13px;
    font-weight: 600;
    border-color: var(--line);
    background: rgba(255, 255, 255, 0.03);
  }

  .hdr-btn.accent {
    border-color: var(--accent);
    background: rgba(121, 223, 190, 0.14);
    color: var(--accent);
  }

  .hdr-icon:active,
  .hdr-btn:active {
    background: rgba(255, 255, 255, 0.08);
  }

  .stage {
    flex: 1;
    min-height: 0;
    position: relative;
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }

  .overlay-bar {
    position: absolute;
    top: 8px;
    left: 8px;
    right: 8px;
    z-index: 10;
    padding: 10px 12px;
    border-radius: 10px;
    background: rgba(25, 28, 33, 0.96);
    border: 1px solid var(--line);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    font-size: 13px;
    box-shadow: 0 6px 20px rgba(0, 0, 0, 0.45);
  }

  .overlay-bar.warn {
    border-color: #e5b567;
  }

  .overlay-bar.error {
    border-color: #e06c75;
  }

  .overlay-text {
    color: var(--ink);
    min-width: 0;
    flex: 1;
    overflow-wrap: anywhere;
  }

  .overlay-actions {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
  }

  .loading-pill {
    position: absolute;
    top: 50%;
    left: 50%;
    transform: translate(-50%, -50%);
    z-index: 5;
    padding: 8px 14px;
    border-radius: 999px;
    background: rgba(25, 28, 33, 0.92);
    border: 1px solid var(--line);
    color: var(--muted);
    font-size: 13px;
    pointer-events: none;
  }

  .backdrop {
    position: absolute;
    inset: 0;
    z-index: 20;
    border: 0;
    padding: 0;
    background: rgba(0, 0, 0, 0.42);
    cursor: default;
  }

  .menu {
    position: absolute;
    top: calc(48px + env(safe-area-inset-top, 0px));
    right: calc(8px + env(safe-area-inset-right, 0px));
    z-index: 30;
    width: 224px;
    border-radius: 12px;
    background: var(--panel);
    border: 1px solid var(--line);
    box-shadow: 0 12px 30px rgba(0, 0, 0, 0.55);
    overflow: hidden;
    display: flex;
    flex-direction: column;
  }

  .menu-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 10px 12px;
    border-bottom: 1px solid var(--line);
    font-size: 14px;
  }

  .menu-label {
    color: var(--ink);
  }

  .stepper {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .step-btn {
    width: 32px;
    height: 32px;
    border-radius: 8px;
    border: 1px solid var(--line);
    background: var(--bg);
    color: var(--ink);
    font: inherit;
    font-size: 16px;
    line-height: 1;
    cursor: pointer;
  }

  .step-btn:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }

  .step-val {
    min-width: 38px;
    text-align: center;
    font-size: 13px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
  }

  .menu-item {
    width: 100%;
    min-height: 44px;
    padding: 10px 14px;
    border: 0;
    background: transparent;
    color: var(--ink);
    text-align: left;
    font: inherit;
    font-size: 14px;
    cursor: pointer;
  }

  .menu-item + .menu-item {
    border-top: 1px solid var(--line);
  }

  .menu-item:active:not(:disabled) {
    background: rgba(255, 255, 255, 0.06);
  }

  .menu-item:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }

  .menu-item.danger {
    color: #e06c75;
  }

  .menu-item.accent {
    color: var(--accent);
  }

  .paste-sheet {
    position: absolute;
    top: calc(56px + env(safe-area-inset-top, 0px));
    left: 12px;
    right: 12px;
    max-width: 440px;
    margin: 0 auto;
    z-index: 30;
    padding: 14px;
    border-radius: 12px;
    background: var(--panel);
    border: 1px solid var(--line);
    box-shadow: 0 12px 30px rgba(0, 0, 0, 0.55);
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .paste-label {
    font-size: 14px;
    font-weight: 600;
    color: var(--ink);
  }

  .paste-input {
    width: 100%;
    padding: 10px;
    border-radius: 8px;
    border: 1px solid var(--line);
    background: var(--bg);
    color: var(--ink);
    font: inherit;
    font-size: 14px;
    resize: vertical;
  }

  .paste-input:focus {
    outline: 2px solid var(--accent);
    outline-offset: -1px;
  }

  .paste-error {
    margin: 0;
    font-size: 12px;
    color: #e06c75;
  }

  .paste-actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
  }

  .mini-btn {
    min-height: 34px;
    padding: 6px 12px;
    border-radius: 8px;
    border: 1px solid var(--line);
    background: var(--bg);
    color: var(--ink);
    font: inherit;
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
    flex-shrink: 0;
  }

  .mini-btn.accent {
    border-color: var(--accent);
    background: rgba(121, 223, 190, 0.14);
    color: var(--accent);
  }

  .mini-btn:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }
</style>

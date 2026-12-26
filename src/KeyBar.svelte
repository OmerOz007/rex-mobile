<script lang="ts">
  interface Props {
    disabled: boolean;
    mode: 'compose' | 'direct';
    ctrl: boolean;
    alt: boolean;
    keyboardOpen: boolean;
    onKey: (seq: string) => void;
    onToggleMode: () => void;
    onToggleCtrl: () => void;
    onToggleAlt: () => void;
    onToggleKeyboard: () => void;
  }

  let {
    disabled,
    mode,
    ctrl,
    alt,
    keyboardOpen,
    onKey,
    onToggleMode,
    onToggleCtrl,
    onToggleAlt,
    onToggleKeyboard,
  }: Props = $props();

  // Keep focus on the active input so tapping accessory keys never dismisses the software keyboard.
  function keepFocus(e: PointerEvent) {
    e.preventDefault();
  }
</script>

<div class="keybar" role="toolbar" aria-label="Terminal keys">
  <button
    type="button"
    class={['key', 'mode', mode === 'direct' && 'active']}
    aria-pressed={mode === 'direct'}
    title={mode === 'compose'
      ? 'Compose mode — tap for Direct mode (passwords & TUI)'
      : 'Direct mode — tap for Compose mode'}
    onpointerdown={keepFocus}
    onclick={onToggleMode}
  >
    {mode === 'compose' ? 'Compose' : 'Direct'}
  </button>

  <span class="sep" aria-hidden="true"></span>

  <div class="keys">
    <button
      type="button"
      class="key"
      {disabled}
      aria-label="Escape"
      onpointerdown={keepFocus}
      onclick={() => onKey('\x1b')}
    >
      Esc
    </button>

    <button
      type="button"
      class="key"
      {disabled}
      aria-label="Tab"
      onpointerdown={keepFocus}
      onclick={() => onKey('\t')}
    >
      Tab
    </button>

    <button
      type="button"
      class={['key', 'mod', ctrl && 'active']}
      {disabled}
      aria-label="Control modifier"
      aria-pressed={ctrl}
      onpointerdown={keepFocus}
      onclick={onToggleCtrl}
    >
      Ctrl
    </button>

    <button
      type="button"
      class={['key', 'mod', alt && 'active']}
      {disabled}
      aria-label="Alt modifier"
      aria-pressed={alt}
      onpointerdown={keepFocus}
      onclick={onToggleAlt}
    >
      Alt
    </button>

    <span class="sep" aria-hidden="true"></span>

    <button
      type="button"
      class="key arrow"
      {disabled}
      aria-label="Left arrow"
      onpointerdown={keepFocus}
      onclick={() => onKey('\x1b[D')}
    >
      <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M10.5 3.5 6 8l4.5 4.5" /></svg>
    </button>

    <button
      type="button"
      class="key arrow"
      {disabled}
      aria-label="Down arrow"
      onpointerdown={keepFocus}
      onclick={() => onKey('\x1b[B')}
    >
      <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 6 8 10.5 12.5 6" /></svg>
    </button>

    <button
      type="button"
      class="key arrow"
      {disabled}
      aria-label="Up arrow"
      onpointerdown={keepFocus}
      onclick={() => onKey('\x1b[A')}
    >
      <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 10 8 5.5 12.5 10" /></svg>
    </button>

    <button
      type="button"
      class="key arrow"
      {disabled}
      aria-label="Right arrow"
      onpointerdown={keepFocus}
      onclick={() => onKey('\x1b[C')}
    >
      <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5.5 3.5 10 8l-4.5 4.5" /></svg>
    </button>

    <span class="sep" aria-hidden="true"></span>

    <button
      type="button"
      class="key enter"
      {disabled}
      aria-label="Enter"
      onpointerdown={keepFocus}
      onclick={() => onKey('\r')}
    >
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <path d="M12.5 4v3.5a1.5 1.5 0 0 1-1.5 1.5H4.5M7 6.5 4.5 9 7 11.5" />
      </svg>
    </button>
  </div>

  <span class="sep" aria-hidden="true"></span>

  <button
    type="button"
    class={['key', 'kbd', keyboardOpen && 'active']}
    {disabled}
    aria-label={keyboardOpen ? 'Hide keyboard' : 'Show keyboard'}
    aria-pressed={keyboardOpen}
    onpointerdown={keepFocus}
    onclick={onToggleKeyboard}
  >
    <svg viewBox="0 0 20 16" aria-hidden="true">
      <rect x="1.5" y="2.5" width="17" height="11" rx="2" />
      <path d="M4.5 6h1M7.5 6h1M10.5 6h1M13.5 6h2M4.5 9h1M7.5 9h5M14.5 9h1" />
    </svg>
  </button>
</div>

<style>
  .keybar {
    flex: none;
    display: flex;
    align-items: center;
    gap: 4px;
    background: var(--panel, #191c21);
    border-top: 1px solid var(--line, #30363d);
    padding: 5px max(6px, env(safe-area-inset-right)) calc(5px + env(safe-area-inset-bottom))
      max(6px, env(safe-area-inset-left));
    user-select: none;
    -webkit-user-select: none;
  }

  .keys {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 4px;
    overflow-x: auto;
    scrollbar-width: none;
  }

  .key.mode {
    flex: none;
    min-width: 64px;
    padding: 0 9px;
    font-weight: 600;
  }

  .key.kbd {
    flex: none;
    min-width: 36px;
  }

  .keys::-webkit-scrollbar {
    display: none;
  }

  .key {
    flex: 1 0 auto;
    min-width: 34px;
    height: 36px;
    padding: 0 7px;
    border: 1px solid var(--line, #30363d);
    border-radius: 7px;
    background: var(--bg, #101215);
    color: var(--ink, #f0f3f6);
    font: 500 12.5px/1 system-ui, -apple-system, sans-serif;
    letter-spacing: 0.01em;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    touch-action: manipulation;
    -webkit-tap-highlight-color: transparent;
    transition: background-color 80ms ease, border-color 80ms ease, color 80ms ease, transform 60ms ease;
  }

  .key svg {
    width: 15px;
    height: 15px;
    fill: none;
    stroke: currentColor;
    stroke-width: 1.75;
    stroke-linecap: round;
    stroke-linejoin: round;
  }

  .key.kbd svg {
    width: 18px;
    height: 15px;
  }

  .key:active:not(:disabled) {
    transform: scale(0.95);
    background: var(--line, #30363d);
  }

  .key.active {
    background: var(--accent, #79dfbe);
    border-color: var(--accent, #79dfbe);
    color: var(--bg, #101215);
    font-weight: 600;
  }

  .key:disabled {
    opacity: 0.42;
    cursor: default;
  }

  .key:focus-visible {
    outline: 2px solid var(--accent, #79dfbe);
    outline-offset: 1px;
  }

  .sep {
    flex: none;
    width: 1px;
    height: 18px;
    background: var(--line, #30363d);
    opacity: 0.6;
  }
</style>

<script lang="ts">
  import { tick } from 'svelte';
  import {
    applyModifiers,
    composeKeyAction,
    extractSingleInsertedChar,
    insertTextAtSelection,
    stripInsertedNewline,
  } from './lib/input';

  const MAX_HEIGHT_PX = 120;

  interface Props {
    draft: string;
    ready: boolean;
    tooLarge: boolean;
    error: string;
    ctrl: boolean;
    alt: boolean;
    onDraftEdit: () => void;
    onSend: () => void;
    onSubmitEnter: () => void;
    onRemoteKey: (data: string, consumedSticky: boolean) => void;
    onFocusChange: (focused: boolean) => void;
  }

  let {
    draft = $bindable(''),
    ready,
    tooLarge,
    error,
    ctrl,
    alt,
    onDraftEdit,
    onSend,
    onSubmitEnter,
    onRemoteKey,
    onFocusChange,
  }: Props = $props();

  let textareaEl = $state.raw<HTMLTextAreaElement | null>(null);
  let composing = false;
  let allowNextLineBreak = false;
  let ignoreNextCompositionEnd = false;
  let revertStickyInput: { value: string; caret: number } | null = null;

  function syncHeight() {
    if (!textareaEl) return;
    textareaEl.style.height = 'auto';
    const next = Math.min(textareaEl.scrollHeight, MAX_HEIGHT_PX);
    textareaEl.style.height = `${next}px`;
    textareaEl.style.overflowY = textareaEl.scrollHeight > MAX_HEIGHT_PX ? 'auto' : 'hidden';
  }

  $effect(() => {
    void draft;
    syncHeight();
  });

  export function focus(): void {
    if (!ready) return;
    textareaEl?.focus({ preventScroll: true });
  }

  export function blur(): void {
    textareaEl?.blur();
  }

  export function currentText(): string {
    return textareaEl ? textareaEl.value : draft;
  }

  export function clearAfterSubmit(): void {
    if (composing) {
      ignoreNextCompositionEnd = true;
    }
    composing = false;
    allowNextLineBreak = false;
    revertStickyInput = null;
    draft = '';
    if (textareaEl) {
      textareaEl.value = '';
      syncHeight();
    }
  }

  export function insertAtSelection(text: string): void {
    if (!ready || !text) return;
    ignoreNextCompositionEnd = false;
    const base = textareaEl ? textareaEl.value : draft;
    const { value, caret } = insertTextAtSelection(
      base,
      text,
      textareaEl?.selectionStart ?? null,
      textareaEl?.selectionEnd ?? null,
    );
    draft = value;
    onDraftEdit();
    void tick().then(() => {
      if (!textareaEl) return;
      textareaEl.focus({ preventScroll: true });
      try {
        textareaEl.setSelectionRange(caret, caret);
      } catch {
        // Ignore if element is not selectable.
      }
      syncHeight();
    });
  }

  function keepFocus(e: PointerEvent) {
    e.preventDefault();
  }

  function restoreTextarea(value: string, caret: number) {
    if (!textareaEl) return;
    textareaEl.value = value;
    try {
      textareaEl.setSelectionRange(caret, caret);
    } catch {
      // Ignore if element is not selectable.
    }
    syncHeight();
  }

  function handleKeyDown(e: KeyboardEvent) {
    allowNextLineBreak = false;
    if (!ready) return;
    if (e.isComposing || composing || e.keyCode === 229) return;

    const hasSelection = textareaEl
      ? textareaEl.selectionStart !== textareaEl.selectionEnd
      : false;
    const action = composeKeyAction(
      e,
      { ctrl, alt },
      { hasDraft: (textareaEl?.value ?? draft).length > 0, hasSelection },
    );

    if (action.kind === 'newline') {
      allowNextLineBreak = true;
      return;
    }
    if (action.kind === 'submit') {
      e.preventDefault();
      onSubmitEnter();
      return;
    }
    if (action.kind === 'remote') {
      e.preventDefault();
      onRemoteKey(action.data, action.consumedSticky);
    }
  }

  function handleKeyUp(e: KeyboardEvent) {
    if (e.key === 'Enter' || e.key === 'Shift') {
      allowNextLineBreak = false;
    }
  }

  function handleBeforeInput(e: InputEvent) {
    if (!ready) return;
    ignoreNextCompositionEnd = false;

    // Route sticky Ctrl/Alt + single character remotely even when mobile IME uses composition.
    if (
      (ctrl || alt) &&
      e.data &&
      e.data.length === 1 &&
      (e.inputType === 'insertText' ||
        e.inputType === 'insertReplacementText' ||
        e.inputType === 'insertCompositionText')
    ) {
      if (e.cancelable) {
        e.preventDefault();
      } else {
        const prev = textareaEl ? textareaEl.value : draft;
        const caret = textareaEl?.selectionStart ?? prev.length;
        revertStickyInput = { value: prev, caret };
        if (composing || e.isComposing) {
          ignoreNextCompositionEnd = true;
        }
      }
      onRemoteKey(applyModifiers(e.data, { ctrl, alt }), true);
      return;
    }

    if (e.isComposing || composing) return;

    if (e.inputType === 'insertLineBreak' || e.inputType === 'insertParagraph') {
      // Keep allowNextLineBreak set through the paired input event for Shift+Enter.
      if (allowNextLineBreak) {
        return;
      }
      if (e.cancelable) {
        e.preventDefault();
        onSubmitEnter();
      }
      // If beforeinput is not cancelable, handleInput will strip the newline and submit once.
    }
  }

  function handleInput(e: Event) {
    const el = textareaEl;
    if (!el) return;
    const ie = e as InputEvent;

    if (revertStickyInput) {
      const { value, caret } = revertStickyInput;
      revertStickyInput = null;
      restoreTextarea(value, caret);
      draft = value;
      return;
    }

    if (ctrl || alt) {
      const inserted = extractSingleInsertedChar(draft, el.value, el.selectionStart);
      if (inserted) {
        const caret = Math.max(0, (el.selectionStart ?? draft.length + 1) - 1);
        if (composing || ie.isComposing) {
          ignoreNextCompositionEnd = true;
        }
        restoreTextarea(draft, caret);
        onRemoteKey(applyModifiers(inserted, { ctrl, alt }), true);
        return;
      }
    }

    if (composing || ie.isComposing) {
      // Keep visible draft in sync during IME composition so Send/KeyBar Enter work on the last word,
      // while never treating composition input as an Enter submit.
      draft = el.value;
      onDraftEdit();
      syncHeight();
      return;
    }

    if (ie.inputType === 'insertLineBreak' || ie.inputType === 'insertParagraph') {
      if (allowNextLineBreak) {
        allowNextLineBreak = false;
        draft = el.value;
        onDraftEdit();
        syncHeight();
        return;
      }
      // Fallback for software keyboards whose insertLineBreak beforeinput was not cancelable or omitted.
      const cleaned = stripInsertedNewline(el.value, el.selectionStart);
      el.value = cleaned;
      draft = cleaned;
      onDraftEdit();
      syncHeight();
      onSubmitEnter();
      return;
    }

    allowNextLineBreak = false;
    draft = el.value;
    onDraftEdit();
    syncHeight();
  }

  function handleCompositionStart() {
    composing = true;
    allowNextLineBreak = false;
    ignoreNextCompositionEnd = false;
  }

  function handleCompositionEnd() {
    composing = false;
    if (ignoreNextCompositionEnd) {
      ignoreNextCompositionEnd = false;
      if (textareaEl) {
        restoreTextarea(draft, draft.length);
      }
      return;
    }
    if (textareaEl) {
      draft = textareaEl.value;
      syncHeight();
    }
  }

  let alertText = $derived(tooLarge ? 'Message exceeds 60 KiB limit.' : error);
  let sendDisabled = $derived(!ready || draft.length === 0 || tooLarge);
</script>

<div class="composer">
  <div class="compose-row">
    <textarea
      class={['compose-input', tooLarge && 'invalid']}
      bind:this={textareaEl}
      value={draft}
      rows="1"
      autocapitalize="off"
      autocomplete="off"
      enterkeyhint="send"
      aria-label="Compose message"
      disabled={!ready}
      placeholder={ready ? 'Use Direct for passwords' : 'Not connected'}
      onfocus={() => onFocusChange(true)}
      onblur={() => onFocusChange(false)}
      onkeydown={handleKeyDown}
      onkeyup={handleKeyUp}
      onbeforeinput={handleBeforeInput}
      oninput={handleInput}
      oncompositionstart={handleCompositionStart}
      oncompositionend={handleCompositionEnd}
    ></textarea>
    <button
      type="button"
      class="send-btn"
      aria-label="Send"
      disabled={sendDisabled}
      onpointerdown={keepFocus}
      onclick={onSend}
    >
      Send
    </button>
  </div>
  {#if alertText}
    <p class="compose-alert" role="alert">{alertText}</p>
  {/if}
</div>

<style>
  .composer {
    flex: none;
    background: var(--panel, #191c21);
    border-top: 1px solid var(--line, #30363d);
    padding: 6px max(8px, env(safe-area-inset-right)) 6px max(8px, env(safe-area-inset-left));
  }

  .compose-row {
    display: flex;
    align-items: flex-end;
    gap: 6px;
  }

  /* 16px font prevents iOS Safari from auto-zooming on focus. */
  .compose-input {
    flex: 1;
    min-width: 0;
    min-height: 36px;
    max-height: 120px;
    margin: 0;
    padding: 7px 10px;
    border: 1px solid var(--line, #30363d);
    border-radius: 10px;
    background: var(--bg, #101215);
    color: var(--ink, #f0f3f6);
    font: 400 16px/1.35 system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
    resize: none;
    overflow-y: hidden;
    -webkit-appearance: none;
    appearance: none;
  }

  .compose-input::placeholder {
    color: var(--muted, #a5afba);
    opacity: 0.8;
  }

  .compose-input:focus {
    outline: none;
    border-color: var(--accent, #79dfbe);
  }

  .compose-input:disabled {
    opacity: 0.55;
    cursor: default;
  }

  .compose-input.invalid {
    border-color: #e06c75;
  }

  .send-btn {
    flex: none;
    height: 36px;
    min-width: 58px;
    padding: 0 12px;
    border: 1px solid var(--accent, #79dfbe);
    border-radius: 10px;
    background: var(--accent, #79dfbe);
    color: var(--bg, #101215);
    font: 600 14px/1 system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
    cursor: pointer;
    touch-action: manipulation;
    -webkit-tap-highlight-color: transparent;
    transition: opacity 80ms ease, transform 60ms ease;
  }

  .send-btn:active:not(:disabled) {
    transform: scale(0.96);
  }

  .send-btn:disabled {
    opacity: 0.35;
    border-color: var(--line, #30363d);
    background: var(--bg, #101215);
    color: var(--muted, #a5afba);
    cursor: default;
  }

  .send-btn:focus-visible {
    outline: 2px solid var(--accent, #79dfbe);
    outline-offset: 1px;
  }

  .compose-alert {
    margin: 4px 2px 0;
    font-size: 12px;
    line-height: 1.3;
    color: #e06c75;
  }
</style>

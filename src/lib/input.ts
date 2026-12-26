export const SENTINEL = '\u200b';

export interface Modifiers {
  ctrl: boolean;
  alt: boolean;
}

export interface KeyLike {
  key: string;
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
}

export interface KeyResult {
  data: string;
  consumedSticky: boolean;
}

export interface CommittedInput {
  kind: 'write' | 'paste' | 'none';
  data: string;
}

export interface ComposeKeyContext {
  hasDraft: boolean;
  hasSelection: boolean;
}

export type ComposeKeyAction =
  | { kind: 'native' }
  | { kind: 'newline' }
  | { kind: 'submit' }
  | { kind: 'remote'; data: string; consumedSticky: boolean };

export function insertTextAtSelection(
  draft: string,
  text: string,
  start: number | null | undefined,
  end: number | null | undefined,
): { value: string; caret: number } {
  const len = draft.length;
  const rawStart = typeof start === 'number' && Number.isFinite(start) ? start : len;
  const rawEnd = typeof end === 'number' && Number.isFinite(end) ? end : rawStart;
  const clampedStart = Math.max(0, Math.min(len, Math.trunc(rawStart)));
  const clampedEnd = Math.max(0, Math.min(len, Math.trunc(rawEnd)));
  const from = Math.min(clampedStart, clampedEnd);
  const to = Math.max(clampedStart, clampedEnd);
  return {
    value: draft.slice(0, from) + text + draft.slice(to),
    caret: from + text.length,
  };
}

export function extractSingleInsertedChar(
  prev: string,
  next: string,
  caretAfter: number | null | undefined,
): string | null {
  if (next.length !== prev.length + 1) return null;
  const pos =
    typeof caretAfter === 'number' && Number.isFinite(caretAfter)
      ? Math.max(1, Math.min(next.length, Math.trunc(caretAfter)))
      : next.length;
  const idx = pos - 1;
  if (next.slice(0, idx) + next.slice(idx + 1) === prev) {
    return next[idx] ?? null;
  }
  return null;
}

export function stripInsertedNewline(value: string, selectionStart: number | null | undefined): string {
  const pos =
    typeof selectionStart === 'number' && Number.isFinite(selectionStart)
      ? Math.max(0, Math.min(value.length, Math.trunc(selectionStart)))
      : value.length;
  if (pos > 1 && value[pos - 2] === '\r' && value[pos - 1] === '\n') {
    return value.slice(0, pos - 2) + value.slice(pos);
  }
  if (pos > 0 && value[pos - 1] === '\n') {
    return value.slice(0, pos - 1) + value.slice(pos);
  }
  return value.replace(/\r?\n$/, '');
}

export function composeKeyAction(
  e: KeyLike,
  sticky: Modifiers,
  ctx: ComposeKeyContext,
): ComposeKeyAction {
  // Never steal browser/OS Meta shortcuts (Cmd+C, Cmd+V, Cmd+A, Cmd+Z, etc.).
  if (e.metaKey) return { kind: 'native' };

  // Let browser handle Ctrl+Shift+C / Ctrl+Shift+V copy/paste.
  if (e.ctrlKey && e.shiftKey && (e.key === 'C' || e.key === 'c' || e.key === 'V' || e.key === 'v')) {
    return { kind: 'native' };
  }

  const usedSticky = sticky.ctrl || sticky.alt;
  const ctrl = e.ctrlKey || sticky.ctrl;
  const alt = e.altKey || sticky.alt;

  if (e.key === 'Enter') {
    if (e.shiftKey && !ctrl && !alt) {
      return { kind: 'newline' };
    }
    if (ctrl || alt) {
      return { kind: 'remote', data: alt ? '\x1b\r' : '\r', consumedSticky: usedSticky };
    }
    return { kind: 'submit' };
  }

  if (e.key === 'Escape') {
    return { kind: 'remote', data: '\x1b', consumedSticky: usedSticky };
  }

  // Only forward arrows remotely from the compose textarea when a sticky modifier is armed;
  // otherwise keep native cursor movement, word jumps and selection inside the draft.
  if (usedSticky) {
    switch (e.key) {
      case 'ArrowUp':
        return { kind: 'remote', data: arrowSequence('A', e.shiftKey, alt, ctrl), consumedSticky: true };
      case 'ArrowDown':
        return { kind: 'remote', data: arrowSequence('B', e.shiftKey, alt, ctrl), consumedSticky: true };
      case 'ArrowRight':
        return { kind: 'remote', data: arrowSequence('C', e.shiftKey, alt, ctrl), consumedSticky: true };
      case 'ArrowLeft':
        return { kind: 'remote', data: arrowSequence('D', e.shiftKey, alt, ctrl), consumedSticky: true };
      default:
        break;
    }
  }

  if ((ctrl || alt) && e.key.length === 1) {
    if (!usedSticky && e.ctrlKey && !e.altKey) {
      const lower = e.key.toLowerCase();
      if (lower === 'v') return { kind: 'native' };
      if ((lower === 'c' || lower === 'x') && ctx.hasSelection) return { kind: 'native' };
      if (lower === 'a' && ctx.hasDraft) return { kind: 'native' };
    }
    return {
      kind: 'remote',
      data: applyModifiers(e.key, { ctrl, alt }),
      consumedSticky: usedSticky,
    };
  }

  return { kind: 'native' };
}

function toControlChar(ch: string): string | null {
  if (ch.length !== 1) return null;
  const code = ch.charCodeAt(0);
  if (code >= 0x41 && code <= 0x5a) return String.fromCharCode(code - 0x40); // A-Z
  if (code >= 0x61 && code <= 0x7a) return String.fromCharCode(code - 0x60); // a-z
  switch (ch) {
    case '@':
    case ' ':
      return '\x00';
    case '[':
      return '\x1b';
    case '\\':
      return '\x1c';
    case ']':
      return '\x1d';
    case '^':
      return '\x1e';
    case '_':
      return '\x1f';
    case '?':
      return '\x7f';
    default:
      return null;
  }
}

export function applyModifiers(text: string, mods: Modifiers): string {
  if (!text || (!mods.ctrl && !mods.alt)) return text;

  const first = text[0] ?? '';
  const rest = text.slice(1);
  let modified = first;

  if (mods.ctrl) {
    const ctrl = toControlChar(first);
    if (ctrl !== null) {
      modified = ctrl;
    }
  }
  if (mods.alt) {
    modified = `\x1b${modified}`;
  }
  return modified + rest;
}

function csiModifierParam(shift: boolean, alt: boolean, ctrl: boolean): number {
  let mask = 0;
  if (shift) mask |= 1;
  if (alt) mask |= 2;
  if (ctrl) mask |= 4;
  return mask > 0 ? mask + 1 : 0;
}

function arrowSequence(finalByte: 'A' | 'B' | 'C' | 'D', shift: boolean, alt: boolean, ctrl: boolean): string {
  const param = csiModifierParam(shift, alt, ctrl);
  return param > 0 ? `\x1b[1;${param}${finalByte}` : `\x1b[${finalByte}`;
}

export function keyEventToSequence(e: KeyLike, sticky: Modifiers): KeyResult | null {
  // Never steal browser/OS Meta shortcuts (Cmd+C, Cmd+V, Cmd+R, etc.)
  if (e.metaKey) return null;

  // Let browser handle Ctrl+Shift+C / Ctrl+Shift+V copy/paste
  if (e.ctrlKey && e.shiftKey && (e.key === 'C' || e.key === 'c' || e.key === 'V' || e.key === 'v')) {
    return null;
  }

  const ctrl = e.ctrlKey || sticky.ctrl;
  const alt = e.altKey || sticky.alt;
  const usedSticky = sticky.ctrl || sticky.alt;

  switch (e.key) {
    case 'Enter':
      return { data: alt ? '\x1b\r' : '\r', consumedSticky: usedSticky };
    case 'Backspace':
      return { data: alt ? '\x1b\x7f' : '\x7f', consumedSticky: usedSticky };
    case 'Tab':
      return { data: e.shiftKey ? '\x1b[Z' : '\t', consumedSticky: false };
    case 'Escape':
      return { data: '\x1b', consumedSticky: usedSticky };
    case 'ArrowUp':
      return { data: arrowSequence('A', e.shiftKey, alt, ctrl), consumedSticky: usedSticky };
    case 'ArrowDown':
      return { data: arrowSequence('B', e.shiftKey, alt, ctrl), consumedSticky: usedSticky };
    case 'ArrowRight':
      return { data: arrowSequence('C', e.shiftKey, alt, ctrl), consumedSticky: usedSticky };
    case 'ArrowLeft':
      return { data: arrowSequence('D', e.shiftKey, alt, ctrl), consumedSticky: usedSticky };
    case 'Home':
      return { data: '\x1b[H', consumedSticky: usedSticky };
    case 'End':
      return { data: '\x1b[F', consumedSticky: usedSticky };
    case 'Delete':
      return { data: '\x1b[3~', consumedSticky: usedSticky };
    case 'Insert':
      return { data: '\x1b[2~', consumedSticky: usedSticky };
    case 'PageUp':
      return { data: '\x1b[5~', consumedSticky: usedSticky };
    case 'PageDown':
      return { data: '\x1b[6~', consumedSticky: usedSticky };
    default:
      break;
  }

  // Only intercept printable keys in keydown when Ctrl or Alt is active.
  // Plain text flows through beforeinput/input/compositionend so mobile IME and desktop share one path.
  if ((ctrl || alt) && e.key.length === 1) {
    return {
      data: applyModifiers(e.key, { ctrl, alt }),
      consumedSticky: usedSticky,
    };
  }

  return null;
}

export function extractCommittedInput(value: string, inputType?: string): CommittedInput {
  if (inputType === 'deleteContentBackward' || value === '') {
    return { kind: 'write', data: '\x7f' };
  }
  if (inputType === 'deleteContentForward') {
    return { kind: 'write', data: '\x1b[3~' };
  }
  if (value === SENTINEL) {
    return { kind: 'none', data: '' };
  }

  let raw: string;
  if (value.startsWith(SENTINEL)) {
    raw = value.slice(SENTINEL.length);
  } else if (value.endsWith(SENTINEL)) {
    raw = value.slice(0, -SENTINEL.length);
  } else {
    raw = value.replaceAll(SENTINEL, '');
  }

  if (!raw) {
    return { kind: 'none', data: '' };
  }

  if (inputType === 'insertFromPaste') {
    return { kind: 'paste', data: raw };
  }

  const normalized = raw.replace(/\r\n|\n/g, '\r');
  return { kind: 'write', data: normalized };
}

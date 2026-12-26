import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  SENTINEL,
  applyModifiers,
  composeKeyAction,
  extractCommittedInput,
  extractSingleInsertedChar,
  insertTextAtSelection,
  keyEventToSequence,
  stripInsertedNewline,
  type KeyLike,
} from '../src/lib/input';

function key(overrides: Partial<KeyLike> & { key: string }): KeyLike {
  return {
    ctrlKey: false,
    altKey: false,
    metaKey: false,
    shiftKey: false,
    ...overrides,
  };
}

describe('extractCommittedInput', () => {
  it('ignores unchanged sentinel (prevents duplicate post-composition input)', () => {
    assert.deepEqual(extractCommittedInput(SENTINEL, 'insertText'), { kind: 'none', data: '' });
  });

  it('extracts plain typed characters, spaces, and IME text once', () => {
    assert.deepEqual(extractCommittedInput(`${SENTINEL}a`, 'insertText'), { kind: 'write', data: 'a' });
    assert.deepEqual(extractCommittedInput(`${SENTINEL} `, 'insertText'), { kind: 'write', data: ' ' });
    assert.deepEqual(extractCommittedInput(`${SENTINEL}日本語`, 'insertCompositionText'), {
      kind: 'write',
      data: '日本語',
    });
  });

  it('handles character inserted before sentinel', () => {
    assert.deepEqual(extractCommittedInput(`x${SENTINEL}`, 'insertText'), { kind: 'write', data: 'x' });
  });

  it('normalizes newline to CR for mobile Enter', () => {
    assert.deepEqual(extractCommittedInput(`${SENTINEL}\n`, 'insertLineBreak'), {
      kind: 'write',
      data: '\r',
    });
    assert.deepEqual(extractCommittedInput(`${SENTINEL}ls\r\n`, 'insertText'), {
      kind: 'write',
      data: 'ls\r',
    });
  });

  it('maps deleted sentinel to Backspace and forward delete to CSI 3~', () => {
    assert.deepEqual(extractCommittedInput('', 'deleteContentBackward'), { kind: 'write', data: '\x7f' });
    assert.deepEqual(extractCommittedInput(''), { kind: 'write', data: '\x7f' });
    assert.deepEqual(extractCommittedInput(SENTINEL, 'deleteContentForward'), {
      kind: 'write',
      data: '\x1b[3~',
    });
  });

  it('routes insertFromPaste as paste without newline mangling', () => {
    assert.deepEqual(extractCommittedInput(`${SENTINEL}line1\nline2`, 'insertFromPaste'), {
      kind: 'paste',
      data: 'line1\nline2',
    });
  });
});

describe('applyModifiers', () => {
  it('converts Ctrl letters and symbols to control bytes', () => {
    assert.equal(applyModifiers('c', { ctrl: true, alt: false }), '\x03');
    assert.equal(applyModifiers('D', { ctrl: true, alt: false }), '\x04');
    assert.equal(applyModifiers('[', { ctrl: true, alt: false }), '\x1b');
    assert.equal(applyModifiers(' ', { ctrl: true, alt: false }), '\x00');
  });

  it('prefixes Alt with ESC and combines Ctrl+Alt', () => {
    assert.equal(applyModifiers('b', { ctrl: false, alt: true }), '\x1bb');
    assert.equal(applyModifiers('c', { ctrl: true, alt: true }), '\x1b\x03');
  });
});

describe('keyEventToSequence', () => {
  const none = { ctrl: false, alt: false };

  it('leaves plain printable keys for input/composition path', () => {
    assert.equal(keyEventToSequence(key({ key: 'a' }), none), null);
    assert.equal(keyEventToSequence(key({ key: ' ' }), none), null);
  });

  it('preserves Meta and Ctrl+Shift+C/V browser shortcuts', () => {
    assert.equal(keyEventToSequence(key({ key: 'v', metaKey: true }), none), null);
    assert.equal(keyEventToSequence(key({ key: 'C', ctrlKey: true, shiftKey: true }), none), null);
    assert.equal(keyEventToSequence(key({ key: 'V', ctrlKey: true, shiftKey: true }), none), null);
  });

  it('maps special keys and sticky modifiers cleanly', () => {
    assert.deepEqual(keyEventToSequence(key({ key: 'Enter' }), none), {
      data: '\r',
      consumedSticky: false,
    });
    assert.deepEqual(keyEventToSequence(key({ key: 'Backspace' }), none), {
      data: '\x7f',
      consumedSticky: false,
    });
    assert.deepEqual(keyEventToSequence(key({ key: 'Tab', shiftKey: true }), none), {
      data: '\x1b[Z',
      consumedSticky: false,
    });
    assert.deepEqual(keyEventToSequence(key({ key: 'ArrowRight' }), { ctrl: true, alt: false }), {
      data: '\x1b[1;5C',
      consumedSticky: true,
    });
    assert.deepEqual(keyEventToSequence(key({ key: 'c' }), { ctrl: true, alt: false }), {
      data: '\x03',
      consumedSticky: true,
    });
  });
});

describe('insertTextAtSelection', () => {
  it('inserts at caret, replaces selection, and appends when offsets are null', () => {
    assert.deepEqual(insertTextAtSelection('hello world', 'dear ', 6, 6), {
      value: 'hello dear world',
      caret: 11,
    });
    assert.deepEqual(insertTextAtSelection('hello world', 'rex', 6, 11), {
      value: 'hello rex',
      caret: 9,
    });
    assert.deepEqual(insertTextAtSelection('hello', '!', null, null), {
      value: 'hello!',
      caret: 6,
    });
  });

  it('handles reversed or out-of-bounds offsets safely', () => {
    assert.deepEqual(insertTextAtSelection('abcd', 'X', 3, 1), {
      value: 'aXd',
      caret: 2,
    });
    assert.deepEqual(insertTextAtSelection('ab', 'Z', -5, 99), {
      value: 'Z',
      caret: 1,
    });
  });
});

describe('composeKeyAction', () => {
  const none = { ctrl: false, alt: false };
  const emptyCtx = { hasDraft: false, hasSelection: false };
  const draftCtx = { hasDraft: true, hasSelection: false };
  const selCtx = { hasDraft: true, hasSelection: true };

  it('submits on plain Enter and inserts newline on Shift+Enter', () => {
    assert.deepEqual(composeKeyAction(key({ key: 'Enter' }), none, draftCtx), { kind: 'submit' });
    assert.deepEqual(composeKeyAction(key({ key: 'Enter' }), none, emptyCtx), { kind: 'submit' });
    assert.deepEqual(composeKeyAction(key({ key: 'Enter', shiftKey: true }), none, draftCtx), {
      kind: 'newline',
    });
  });

  it('keeps native editing arrows, Backspace, and plain typing local in draft', () => {
    for (const k of ['a', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'Backspace', 'Delete']) {
      assert.deepEqual(composeKeyAction(key({ key: k }), none, draftCtx), { kind: 'native' });
    }
    assert.deepEqual(composeKeyAction(key({ key: 'ArrowLeft', ctrlKey: true }), none, draftCtx), {
      kind: 'native',
    });
  });

  it('preserves native clipboard/selection shortcuts while forwarding remote Ctrl+C and Esc', () => {
    assert.deepEqual(composeKeyAction(key({ key: 'Escape' }), none, draftCtx), {
      kind: 'remote',
      data: '\x1b',
      consumedSticky: false,
    });
    assert.deepEqual(composeKeyAction(key({ key: 'c', ctrlKey: true }), none, draftCtx), {
      kind: 'remote',
      data: '\x03',
      consumedSticky: false,
    });
    assert.deepEqual(composeKeyAction(key({ key: 'c', ctrlKey: true }), none, selCtx), {
      kind: 'native',
    });
    assert.deepEqual(composeKeyAction(key({ key: 'v', ctrlKey: true }), none, draftCtx), {
      kind: 'native',
    });
    assert.deepEqual(composeKeyAction(key({ key: 'a', ctrlKey: true }), none, draftCtx), {
      kind: 'native',
    });
    assert.deepEqual(composeKeyAction(key({ key: 'a', ctrlKey: true }), none, emptyCtx), {
      kind: 'remote',
      data: '\x01',
      consumedSticky: false,
    });
    assert.deepEqual(composeKeyAction(key({ key: 'c', metaKey: true }), none, draftCtx), {
      kind: 'native',
    });
  });

  it('always routes sticky Ctrl/Alt keys remotely even with selection', () => {
    assert.deepEqual(composeKeyAction(key({ key: 'c' }), { ctrl: true, alt: false }, selCtx), {
      kind: 'remote',
      data: '\x03',
      consumedSticky: true,
    });
    assert.deepEqual(composeKeyAction(key({ key: 'ArrowRight' }), { ctrl: true, alt: false }, draftCtx), {
      kind: 'remote',
      data: '\x1b[1;5C',
      consumedSticky: true,
    });
  });
});

describe('stripInsertedNewline', () => {
  it('removes a single inserted newline at the caret or end', () => {
    assert.equal(stripInsertedNewline('echo hi\n', 8), 'echo hi');
    assert.equal(stripInsertedNewline('line1\n\nline2', 7), 'line1\nline2');
    assert.equal(stripInsertedNewline('hello\nworld', 6), 'helloworld');
    assert.equal(stripInsertedNewline('trailing\n', null), 'trailing');
    assert.equal(stripInsertedNewline('crlf\r\n', 6), 'crlf');
  });
});

describe('extractSingleInsertedChar', () => {
  it('extracts a single inserted character at the caret or end', () => {
    assert.equal(extractSingleInsertedChar('', 'c', 1), 'c');
    assert.equal(extractSingleInsertedChar('echo hi', 'echo hic', 8), 'c');
    assert.equal(extractSingleInsertedChar('ab', 'axb', 2), 'x');
    assert.equal(extractSingleInsertedChar('ab', 'abc', null), 'c');
  });

  it('returns null for deletions, multi-char inserts, or mismatched edits', () => {
    assert.equal(extractSingleInsertedChar('abc', 'ab', 2), null);
    assert.equal(extractSingleInsertedChar('a', 'abc', 3), null);
    assert.equal(extractSingleInsertedChar('ab', 'xyc', 3), null);
  });
});

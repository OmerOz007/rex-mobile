import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { decodeSnapshot } from '../src/lib/snapshot';

// Captured 80x24 VT snapshots from an isolated Rex server (trim:false, unwrap:false,
// extra_cursor:true, extra_modes:true).
const PRIMARY_VT_CAPTURE =
  Array.from({ length: 60 }, (_, i) => String(i + 1)).join('\r\n') +
  '\r\nA\x1b[0m\x1b[1m\x1b[38;5;1mred<&>\x1b[9C\x1b[0m界\r\n\x1b[3CgapZ\x1b[5;8H';

const ALT_VT_CAPTURE =
  '\x1b[?25l\x1b[?1049h\r\n\r\n\x1b[8C\x1b[0m\x1b[48;5;4mhi\x1b[0m\r\n\r\n\x1b[1Ctest' +
  '\r\n'.repeat(19) +
  '\x1b[5;6H';

describe('decodeSnapshot real Rex captures', () => {
  it('decodes primary 80x24 capture with history, SGR, CUF gaps, Unicode, and cursor', () => {
    const snap = decodeSnapshot({ cols: 80, rows: 24, vt: PRIMARY_VT_CAPTURE });

    assert.equal(snap.cols, 80);
    assert.equal(snap.rows, 24);
    assert.equal(snap.alternate, false);
    assert.deepEqual(snap.cursor, { x: 7, y: 4 });
    assert.equal(snap.lines.length, 62);

    assert.deepEqual(snap.lines[0], [{ text: '1', style: '' }]);
    assert.deepEqual(snap.lines[59], [{ text: '60', style: '' }]);

    assert.deepEqual(snap.lines[60], [
      { text: 'A', style: '' },
      { text: 'red<&>', style: 'color:#e06c75;font-weight:700' },
      { text: '         界', style: '' },
    ]);

    assert.deepEqual(snap.lines[61], [{ text: '   gapZ', style: '' }]);
  });

  it('decodes alternate 80x24 capture with alternate screen, hidden cursor, and trailing blanks', () => {
    const snap = decodeSnapshot({ cols: 80, rows: 24, vt: ALT_VT_CAPTURE });

    assert.equal(snap.cols, 80);
    assert.equal(snap.rows, 24);
    assert.equal(snap.alternate, true);
    assert.equal(snap.cursor, null);
    assert.equal(snap.lines.length, 24);

    assert.deepEqual(snap.lines[0], []);
    assert.deepEqual(snap.lines[1], []);
    assert.deepEqual(snap.lines[2], [
      { text: '        ', style: '' },
      { text: 'hi', style: 'background-color:#61afef' },
    ]);
    assert.deepEqual(snap.lines[3], []);
    assert.deepEqual(snap.lines[4], [{ text: ' test', style: '' }]);

    for (let y = 5; y < 24; y++) {
      assert.deepEqual(snap.lines[y], [], `expected blank row at index ${y}`);
    }
  });
});

describe('decodeSnapshot SGR attributes and colors', () => {
  it('decodes 16-color standard and bright foreground/background', () => {
    const snap = decodeSnapshot({
      cols: 40,
      rows: 1,
      vt: '\x1b[32;44mgreen-on-blue\x1b[91;100mbright\x1b[39;49mplain',
    });

    assert.deepEqual(snap.lines[0], [
      { text: 'green-on-blue', style: 'color:#98c379;background-color:#61afef' },
      { text: 'bright', style: 'color:#f48771;background-color:#5c6370' },
      { text: 'plain', style: '' },
    ]);
  });

  it('decodes 256-color indexed palette (ANSI, 6x6x6 cube, grayscale) with ; and :', () => {
    const snap = decodeSnapshot({
      cols: 40,
      rows: 1,
      vt: '\x1b[38;5;196mcube\x1b[48:5:232mgray\x1b[38;5;255mwhite\x1b[0m',
    });

    assert.deepEqual(snap.lines[0], [
      { text: 'cube', style: 'color:#ff0000' },
      { text: 'gray', style: 'color:#ff0000;background-color:#080808' },
      { text: 'white', style: 'color:#eeeeee;background-color:#080808' },
    ]);
  });

  it('decodes 24-bit truecolor with semicolon and colon forms (with and without colorspace)', () => {
    const snap = decodeSnapshot({
      cols: 40,
      rows: 1,
      vt: '\x1b[38;2;18;52;86ma\x1b[48:2::171:205:239mb\x1b[38:2:255:0:128mc',
    });

    assert.deepEqual(snap.lines[0], [
      { text: 'a', style: 'color:#123456' },
      { text: 'b', style: 'color:#123456;background-color:#abcdef' },
      { text: 'c', style: 'color:#ff0080;background-color:#abcdef' },
    ]);
  });

  it('decodes text styles, underline variants, underline color, inverse, invisible, and resets', () => {
    const snap = decodeSnapshot({
      cols: 80,
      rows: 1,
      vt:
        '\x1b[1;2;3;4:3;9;58;2;255;100;0mstyled' +
        '\x1b[22;23;24;29mreset' +
        '\x1b[7minv' +
        '\x1b[27;8mhid' +
        '\x1b[28mvis',
    });

    assert.deepEqual(snap.lines[0], [
      {
        text: 'styled',
        style:
          'font-weight:700;opacity:0.65;font-style:italic;text-decoration-line:underline line-through;text-decoration-style:wavy;text-decoration-color:#ff6400',
      },
      { text: 'reset', style: '' },
      { text: 'inv', style: 'color:#101215;background-color:#f0f3f6' },
      { text: 'hid', style: 'color:transparent' },
      { text: 'vis', style: '' },
    ]);
  });

  it('merges adjacent runs with identical styles across no-op SGR transitions', () => {
    const snap = decodeSnapshot({
      cols: 40,
      rows: 1,
      vt: '\x1b[1mhel\x1b[1mlo\x1b[m wor\x1b[0mld',
    });

    assert.deepEqual(snap.lines[0], [
      { text: 'hello', style: 'font-weight:700' },
      { text: ' world', style: '' },
    ]);
  });
});

describe('decodeSnapshot modes, cursor, and line handling', () => {
  it('handles mode toggles, combined DECSET params, and cursor visibility', () => {
    const snap = decodeSnapshot({
      cols: 80,
      rows: 24,
      vt: '\x1b[?1049;25hhi\x1b[1;1H',
    });
    assert.equal(snap.alternate, true);
    assert.deepEqual(snap.cursor, { x: 0, y: 0 });

    const back = decodeSnapshot({
      cols: 80,
      rows: 24,
      vt: '\x1b[?1049h\x1b[?1049l\x1b[?25l\x1b[?25hhi\x1b[H',
    });
    assert.equal(back.alternate, false);
    assert.deepEqual(back.cursor, { x: 0, y: 0 });
  });

  it('clamps out-of-bounds cursor to active grid and handles partial CUP params', () => {
    const clamped = decodeSnapshot({
      cols: 10,
      rows: 5,
      vt: 'x\x1b[99;99H',
    });
    assert.deepEqual(clamped.cursor, { x: 9, y: 4 });

    const partialRow = decodeSnapshot({
      cols: 10,
      rows: 5,
      vt: 'x\x1b[3H',
    });
    assert.deepEqual(partialRow.cursor, { x: 0, y: 2 });

    const partialCol = decodeSnapshot({
      cols: 10,
      rows: 5,
      vt: 'x\x1b[;4H',
    });
    assert.deepEqual(partialCol.cursor, { x: 3, y: 0 });
  });

  it('pads empty or short snapshots to rows so last rows entries are always active', () => {
    const empty = decodeSnapshot({ cols: 80, rows: 4, vt: '' });
    assert.equal(empty.lines.length, 4);
    assert.deepEqual(empty.lines, [[], [], [], []]);
    assert.equal(empty.cursor, null);
    assert.equal(empty.alternate, false);
  });

  it('preserves Unicode surrogate pairs, combining marks, and CJK characters', () => {
    const snap = decodeSnapshot({
      cols: 40,
      rows: 1,
      vt: '🚀 café 日本語 e\u0301',
    });
    assert.deepEqual(snap.lines[0], [{ text: '🚀 café 日本語 e\u0301', style: '' }]);
  });
});

describe('decodeSnapshot safety and bounds', () => {
  it('caps CUF horizontal gap expansion to cols to prevent memory DoS', () => {
    const snap = decodeSnapshot({
      cols: 12,
      rows: 1,
      vt: '\x1b[99999999C!\x1b[500C?',
    });
    assert.deepEqual(snap.lines[0], [
      { text: `${' '.repeat(12)}!?`, style: '' },
    ]);
  });

  it('strips OSC, DCS, unknown CSI, C0, DEL, and C1 controls so none reach DOM', () => {
    const malicious =
      '\x1b]8;;javascript:alert(1)\x07click\x1b]8;;\x1b\\' +
      '\x1b]52;c;SGVsbG8=\x07' +
      '\x1bP+q544e\x1b\\' +
      '\x1b[2J' +
      'ok\x00\x07\x08\x1f\x7f\u0080\u009b31m!';
    const snap = decodeSnapshot({ cols: 40, rows: 1, vt: malicious });
    assert.deepEqual(snap.lines[0], [{ text: 'clickok31m!', style: '' }]);
    for (const line of snap.lines) {
      for (const run of line) {
        assert.doesNotMatch(run.text, /[\x00-\x1f\x7f-\x9f]/);
      }
    }
  });

  it('never emits untrusted CSS from malformed SGR parameters', () => {
    const snap = decodeSnapshot({
      cols: 40,
      rows: 1,
      vt: '\x1b[38;2;999;0;0m\x1b[38;5;300m\x1b[1;999999m\x1b[38;2;1;2mtest',
    });
    assert.deepEqual(snap.lines[0], [{ text: 'test', style: 'font-weight:700' }]);
  });

  it('handles truncated escape sequences and zero dimensions without throwing', () => {
    const truncated = decodeSnapshot({ cols: 10, rows: 2, vt: 'abc\x1b[38;2;10' });
    assert.deepEqual(truncated.lines, [[{ text: 'abc', style: '' }], []]);

    const zero = decodeSnapshot({ cols: 0, rows: 0, vt: '\x1b[5Cabc\x1b[1;1H' });
    assert.equal(zero.cols, 0);
    assert.equal(zero.rows, 0);
    assert.equal(zero.cursor, null);
    assert.deepEqual(zero.lines, [[{ text: 'abc', style: '' }]]);
  });

  it('ignores private CSI sequences like XTMODKEYS (>4;2m) instead of misparsing as SGR/CUP/CUF', () => {
    const snap = decodeSnapshot({
      cols: 40,
      rows: 4,
      vt: '\x1b[>4;2m\x1b[?5;8H\x1b[>5Cplain',
    });
    assert.equal(snap.cursor, null);
    assert.deepEqual(snap.lines[0], [{ text: 'plain', style: '' }]);
  });

  it('keeps CUF gaps unstyled (no background smear) and treats CSI C / CSI 0C as 1 space', () => {
    const snap = decodeSnapshot({
      cols: 40,
      rows: 2,
      vt: '\x1b[44;4ma\x1b[3Cb\x1b[Cc\x1b[0Cd\r\ne',
    });
    assert.deepEqual(snap.lines[0], [
      { text: 'a', style: 'background-color:#61afef;text-decoration-line:underline' },
      { text: '   ', style: '' },
      { text: 'b', style: 'background-color:#61afef;text-decoration-line:underline' },
      { text: ' ', style: '' },
      { text: 'c', style: 'background-color:#61afef;text-decoration-line:underline' },
      { text: ' ', style: '' },
      { text: 'd', style: 'background-color:#61afef;text-decoration-line:underline' },
    ]);
    assert.deepEqual(snap.lines[1], [
      { text: 'e', style: 'background-color:#61afef;text-decoration-line:underline' },
    ]);
  });

  it('only ever emits allowlisted CSS declarations in Run.style', () => {
    const ALLOWED_DECL =
      /^(color:(#[0-9a-f]{6}|transparent)|background-color:#[0-9a-f]{6}|font-weight:700|opacity:0\.65|font-style:italic|text-decoration-line:(underline|line-through|underline line-through)|text-decoration-style:(double|wavy|dotted|dashed)|text-decoration-color:#[0-9a-f]{6})$/;

    const snap = decodeSnapshot({
      cols: 80,
      rows: 2,
      vt:
        '\x1b[1;2;3;4:3;7;9;38;2;12;34;56;48;5;200;58;5;196ma' +
        '\x1b[0;8;38;5;0mb\x1b[0;4:2mc\x1b[0;4:4md\x1b[0;4:5me',
    });

    for (const line of snap.lines) {
      for (const run of line) {
        if (!run.style) continue;
        for (const decl of run.style.split(';')) {
          assert.match(decl, ALLOWED_DECL, `unexpected CSS declaration: ${decl}`);
        }
      }
    }
  });
});

import type { Frame } from './screen';

export interface Run {
  text: string;
  style: string;
}

export interface Cursor {
  x: number;
  y: number;
}

export interface Snapshot {
  cols: number;
  rows: number;
  alternate: boolean;
  cursor: Cursor | null;
  lines: Run[][];
}

const DEFAULT_FG = '#f0f3f6';
const DEFAULT_BG = '#101215';

const ANSI_16: readonly string[] = [
  '#1c2026', // 0 black
  '#e06c75', // 1 red
  '#98c379', // 2 green
  '#e5c07b', // 3 yellow
  '#61afef', // 4 blue
  '#c678dd', // 5 magenta
  '#56b6c2', // 6 cyan
  '#dcdfe4', // 7 white
  '#5c6370', // 8 bright black
  '#f48771', // 9 bright red
  '#b5e890', // 10 bright green
  '#f0d191', // 11 bright yellow
  '#82c4ff', // 12 bright blue
  '#dfa0f0', // 13 bright magenta
  '#73d0dc', // 14 bright cyan
  '#ffffff', // 15 bright white
];

const CUBE_LEVELS: readonly number[] = [0, 95, 135, 175, 215, 255];

type UnderlineStyle = 'none' | 'solid' | 'double' | 'wavy' | 'dotted' | 'dashed';

interface SgrState {
  fg: string | null;
  bg: string | null;
  underlineColor: string | null;
  bold: boolean;
  faint: boolean;
  italic: boolean;
  underline: UnderlineStyle;
  inverse: boolean;
  invisible: boolean;
  strikethrough: boolean;
}

function defaultSgr(): SgrState {
  return {
    fg: null,
    bg: null,
    underlineColor: null,
    bold: false,
    faint: false,
    italic: false,
    underline: 'none',
    inverse: false,
    invisible: false,
    strikethrough: false,
  };
}

function resetSgr(state: SgrState): void {
  state.fg = null;
  state.bg = null;
  state.underlineColor = null;
  state.bold = false;
  state.faint = false;
  state.italic = false;
  state.underline = 'none';
  state.inverse = false;
  state.invisible = false;
  state.strikethrough = false;
}

function hexByte(n: number): string {
  return n.toString(16).padStart(2, '0');
}

function rgbHex(r: number, g: number, b: number): string {
  return `#${hexByte(r)}${hexByte(g)}${hexByte(b)}`;
}

function indexedColor(index: number): string | null {
  if (!Number.isInteger(index) || index < 0 || index > 255) return null;
  if (index < 16) return ANSI_16[index];
  if (index < 232) {
    const n = index - 16;
    const r = CUBE_LEVELS[Math.floor(n / 36)];
    const g = CUBE_LEVELS[Math.floor((n % 36) / 6)];
    const b = CUBE_LEVELS[n % 6];
    return rgbHex(r, g, b);
  }
  const v = 8 + (index - 232) * 10;
  return rgbHex(v, v, v);
}

function parseNonNegInt(raw: string | undefined): number | null {
  if (raw === undefined || raw.length === 0) return null;
  let value = 0;
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code < 0x30 || code > 0x39) return null;
    value = value * 10 + (code - 0x30);
    if (value > 1_000_000) return 1_000_000;
  }
  return value;
}

function parseByte(raw: string | undefined): number | null {
  const n = parseNonNegInt(raw);
  if (n === null || n > 255) return null;
  return n;
}

function assignExtendedColor(state: SgrState, target: number, color: string | null): void {
  if (color === null) return;
  if (target === 38) state.fg = color;
  else if (target === 48) state.bg = color;
  else if (target === 58) state.underlineColor = color;
}

function applySgr(state: SgrState, paramStr: string): void {
  if (paramStr.length === 0) {
    resetSgr(state);
    return;
  }

  const parts = paramStr.split(';');
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part.length === 0) {
      resetSgr(state);
      continue;
    }

    if (part.includes(':')) {
      const sub = part.split(':');
      const code = parseNonNegInt(sub[0]);
      if (code === null) continue;

      if (code === 4) {
        const styleCode = sub.length > 1 && sub[1].length > 0 ? parseNonNegInt(sub[1]) : 1;
        if (styleCode === 0) state.underline = 'none';
        else if (styleCode === 1) state.underline = 'solid';
        else if (styleCode === 2) state.underline = 'double';
        else if (styleCode === 3) state.underline = 'wavy';
        else if (styleCode === 4) state.underline = 'dotted';
        else if (styleCode === 5) state.underline = 'dashed';
        continue;
      }

      if (code === 38 || code === 48 || code === 58) {
        const mode = parseNonNegInt(sub[1]);
        if (mode === 5 && sub.length >= 3) {
          const idx = parseByte(sub[2]);
          if (idx !== null) assignExtendedColor(state, code, indexedColor(idx));
        } else if (mode === 2) {
          const base = sub.length >= 6 ? 3 : 2;
          if (sub.length >= base + 3) {
            const r = parseByte(sub[base]);
            const g = parseByte(sub[base + 1]);
            const b = parseByte(sub[base + 2]);
            if (r !== null && g !== null && b !== null) {
              assignExtendedColor(state, code, rgbHex(r, g, b));
            }
          }
        }
      }
      continue;
    }

    const code = parseNonNegInt(part);
    if (code === null) continue;

    if (code === 38 || code === 48 || code === 58) {
      const mode = parseNonNegInt(parts[i + 1]);
      if (mode === 5) {
        if (i + 2 < parts.length) {
          const idx = parseByte(parts[i + 2]);
          if (idx !== null) assignExtendedColor(state, code, indexedColor(idx));
          i += 2;
        } else {
          break;
        }
      } else if (mode === 2) {
        if (i + 4 < parts.length) {
          const r = parseByte(parts[i + 2]);
          const g = parseByte(parts[i + 3]);
          const b = parseByte(parts[i + 4]);
          if (r !== null && g !== null && b !== null) {
            assignExtendedColor(state, code, rgbHex(r, g, b));
          }
          i += 4;
        } else {
          break;
        }
      }
      continue;
    }

    if (code === 0) resetSgr(state);
    else if (code === 1) state.bold = true;
    else if (code === 2) state.faint = true;
    else if (code === 3) state.italic = true;
    else if (code === 4) state.underline = 'solid';
    else if (code === 7) state.inverse = true;
    else if (code === 8) state.invisible = true;
    else if (code === 9) state.strikethrough = true;
    else if (code === 21) state.underline = 'double';
    else if (code === 22) {
      state.bold = false;
      state.faint = false;
    } else if (code === 23) state.italic = false;
    else if (code === 24) state.underline = 'none';
    else if (code === 27) state.inverse = false;
    else if (code === 28) state.invisible = false;
    else if (code === 29) state.strikethrough = false;
    else if (code >= 30 && code <= 37) state.fg = ANSI_16[code - 30];
    else if (code === 39) state.fg = null;
    else if (code >= 40 && code <= 47) state.bg = ANSI_16[code - 40];
    else if (code === 49) state.bg = null;
    else if (code === 59) state.underlineColor = null;
    else if (code >= 90 && code <= 97) state.fg = ANSI_16[code - 90 + 8];
    else if (code >= 100 && code <= 107) state.bg = ANSI_16[code - 100 + 8];
  }
}

function buildStyle(state: SgrState): string {
  const decls: string[] = [];

  let fg = state.fg;
  let bg = state.bg;
  if (state.inverse) {
    const resolvedFg = fg ?? DEFAULT_FG;
    const resolvedBg = bg ?? DEFAULT_BG;
    fg = resolvedBg;
    bg = resolvedFg;
  }

  if (state.invisible) {
    decls.push('color:transparent');
  } else if (fg !== null) {
    decls.push(`color:${fg}`);
  }
  if (bg !== null) {
    decls.push(`background-color:${bg}`);
  }
  if (state.bold) {
    decls.push('font-weight:700');
  }
  if (state.faint) {
    decls.push('opacity:0.65');
  }
  if (state.italic) {
    decls.push('font-style:italic');
  }

  const hasUnderline = state.underline !== 'none';
  if (hasUnderline && state.strikethrough) {
    decls.push('text-decoration-line:underline line-through');
  } else if (hasUnderline) {
    decls.push('text-decoration-line:underline');
  } else if (state.strikethrough) {
    decls.push('text-decoration-line:line-through');
  }

  if (hasUnderline && state.underline !== 'solid') {
    decls.push(`text-decoration-style:${state.underline}`);
  }
  if (hasUnderline && state.underlineColor !== null) {
    decls.push(`text-decoration-color:${state.underlineColor}`);
  }

  return decls.join(';');
}

function appendRun(line: Run[], text: string, style: string): void {
  if (text.length === 0) return;
  const last = line[line.length - 1];
  if (last && last.style === style) {
    last.text += text;
  } else {
    line.push({ text, style });
  }
}

function skipStringTerminated(vt: string, start: number): number {
  let i = start;
  while (i < vt.length) {
    const ch = vt.charCodeAt(i);
    if (ch === 0x07) return i + 1; // BEL
    if (ch === 0x1b && i + 1 < vt.length && vt.charCodeAt(i + 1) === 0x5c) {
      return i + 2; // ST (ESC \)
    }
    i++;
  }
  return vt.length;
}

const MAX_GAP_BUDGET = 4096;

function isPrivatePrefixByte(code: number): boolean {
  return code >= 0x3c && code <= 0x3f;
}

export function decodeSnapshot(frame: Frame): Snapshot {
  const cols = Number.isFinite(frame.cols) ? Math.max(0, Math.floor(frame.cols)) : 0;
  const rows = Number.isFinite(frame.rows) ? Math.max(0, Math.floor(frame.rows)) : 0;
  const vt = typeof frame.vt === 'string' ? frame.vt : '';
  const lineGapLimit = Math.min(cols, MAX_GAP_BUDGET);

  const sgr = defaultSgr();
  let cachedStyle = '';
  let styleDirty = false;

  const lines: Run[][] = [[]];
  let currentLine = lines[0];
  let gapBudget = lineGapLimit;

  let alternate = false;
  let cursorVisible = true;
  let rawCursor: Cursor | null = null;

  let textStart = -1;

  const flushText = (end: number): void => {
    if (textStart < 0 || end <= textStart) {
      textStart = -1;
      return;
    }
    if (styleDirty) {
      cachedStyle = buildStyle(sgr);
      styleDirty = false;
    }
    appendRun(currentLine, vt.slice(textStart, end), cachedStyle);
    textStart = -1;
  };

  let i = 0;
  while (i < vt.length) {
    const ch = vt.charCodeAt(i);

    if (ch === 0x1b) {
      flushText(i);
      if (i + 1 >= vt.length) break;
      const next = vt.charCodeAt(i + 1);

      if (next === 0x5b) {
        // CSI: ESC [ params intermediates final
        let j = i + 2;
        const paramStart = j;
        while (j < vt.length) {
          const c = vt.charCodeAt(j);
          if (c >= 0x30 && c <= 0x3f) j++;
          else break;
        }
        const paramEnd = j;
        while (j < vt.length) {
          const c = vt.charCodeAt(j);
          if (c >= 0x20 && c <= 0x2f) j++;
          else break;
        }
        if (j >= vt.length) {
          i = vt.length;
          break;
        }
        const finalByte = vt.charCodeAt(j);
        if (finalByte >= 0x40 && finalByte <= 0x7e) {
          const params = vt.slice(paramStart, paramEnd);
          const hasIntermediates = j > paramEnd;

          if (!hasIntermediates) {
            const hasPrivatePrefix =
              params.length > 0 && isPrivatePrefixByte(params.charCodeAt(0));

            if (hasPrivatePrefix) {
              if ((finalByte === 0x68 || finalByte === 0x6c) && params.charCodeAt(0) === 0x3f) {
                // DECSET ('h') / DECRST ('l')
                const enabled = finalByte === 0x68;
                const modes = params.slice(1).split(';');
                for (const modeStr of modes) {
                  const mode = parseNonNegInt(modeStr);
                  if (mode === 1049 || mode === 1047 || mode === 47) {
                    alternate = enabled;
                  } else if (mode === 25) {
                    cursorVisible = enabled;
                  }
                }
              }
            } else if (finalByte === 0x6d) {
              // SGR ('m')
              applySgr(sgr, params);
              styleDirty = true;
            } else if (finalByte === 0x43) {
              // CUF ('C'): bounded horizontal gap
              const parsed = params.length === 0 ? 1 : parseNonNegInt(params);
              const requested = parsed === null ? 0 : parsed === 0 ? 1 : parsed;
              const count = Math.min(requested, gapBudget);
              if (count > 0) {
                appendRun(currentLine, ' '.repeat(count), '');
                gapBudget -= count;
              }
            } else if (finalByte === 0x48 || finalByte === 0x66) {
              // CUP ('H') / HVP ('f'): 1-based row;col
              const parts = params.split(';');
              const row1 = parts[0] ? (parseNonNegInt(parts[0]) ?? 1) : 1;
              const col1 = parts[1] ? (parseNonNegInt(parts[1]) ?? 1) : 1;
              rawCursor = {
                x: Math.max(0, col1 - 1),
                y: Math.max(0, row1 - 1),
              };
            }
          }
          i = j + 1;
        } else {
          i = j;
        }
        continue;
      }

      if (next === 0x5d || next === 0x50 || next === 0x58 || next === 0x5e || next === 0x5f) {
        // OSC (]), DCS (P), SOS (X), PM (^), APC (_)
        i = skipStringTerminated(vt, i + 2);
        continue;
      }

      // Standard ESC sequence: ESC intermediates final
      let j = i + 1;
      while (j < vt.length) {
        const c = vt.charCodeAt(j);
        if (c >= 0x20 && c <= 0x2f) j++;
        else break;
      }
      i = j < vt.length ? j + 1 : vt.length;
      continue;
    }

    if (ch === 0x0d) {
      // CR or CRLF
      flushText(i);
      if (i + 1 < vt.length && vt.charCodeAt(i + 1) === 0x0a) {
        currentLine = [];
        lines.push(currentLine);
        gapBudget = lineGapLimit;
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }

    if (ch === 0x0a) {
      // LF
      flushText(i);
      currentLine = [];
      lines.push(currentLine);
      gapBudget = lineGapLimit;
      i += 1;
      continue;
    }

    if (ch < 0x20 || ch === 0x7f || (ch >= 0x80 && ch <= 0x9f)) {
      // Strip C0, DEL, and C1 control characters so no raw controls reach the DOM.
      flushText(i);
      i += 1;
      continue;
    }

    if (textStart < 0) textStart = i;
    i += 1;
  }

  flushText(vt.length);

  while (lines.length < rows) {
    lines.push([]);
  }

  let cursor: Cursor | null = null;
  if (cursorVisible && rawCursor !== null && cols > 0 && rows > 0) {
    cursor = {
      x: Math.min(rawCursor.x, cols - 1),
      y: Math.min(rawCursor.y, rows - 1),
    };
  }

  return {
    cols,
    rows,
    alternate,
    cursor,
    lines,
  };
}

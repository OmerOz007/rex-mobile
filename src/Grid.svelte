<script module lang="ts">
  export const TERMINAL_FONT_FAMILY =
    "ui-monospace, 'SFMono-Regular', Menlo, Monaco, Consolas, monospace";
  export const ROW_HEIGHT_RATIO = 1.25;
  export const CELL_PROBE_CHARS = 64;
  export const CELL_PROBE_TEXT = '0'.repeat(CELL_PROBE_CHARS);

  export function measureProbeCell(
    probeEl: HTMLElement | null,
    fontSize: number,
  ): { width: number; height: number } | null {
    if (!probeEl || !Number.isFinite(fontSize) || fontSize <= 0) return null;
    const width = probeEl.getBoundingClientRect().width / CELL_PROBE_CHARS;
    const height = fontSize * ROW_HEIGHT_RATIO;
    return Number.isFinite(width) && width > 0 && height > 0 ? { width, height } : null;
  }
</script>

<script lang="ts">
  import { onMount } from 'svelte';
  import type { Run, Snapshot } from './lib/snapshot';

  interface Props {
    snapshot: Snapshot;
    fontSize: number;
    cellWidth?: number | null;
  }

  interface RenderedPart {
    text: string;
    wide: boolean;
  }

  interface RenderedRun {
    style: string;
    text: string;
    parts: RenderedPart[] | null;
  }

  interface RowModel {
    sig: string;
    runs: RenderedRun[];
  }

  const NON_ASCII_RE = /[^\x00-\x7f]/;
  const EMOJI_PRES_RE = /\p{Emoji_Presentation}/u;

  const segmenter =
    typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
      ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
      : null;

  function isWideCodePoint(cp: number): boolean {
    return (
      (cp >= 0x1100 && cp <= 0x115f) ||
      cp === 0x2329 ||
      cp === 0x232a ||
      (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe19) ||
      (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x20000 && cp <= 0x2fffd) ||
      (cp >= 0x30000 && cp <= 0x3fffd)
    );
  }

  function isWideGrapheme(grapheme: string): boolean {
    const cp = grapheme.codePointAt(0);
    if (cp === undefined || cp < 0x80) return false;
    if (isWideCodePoint(cp)) return true;
    return EMOJI_PRES_RE.test(grapheme) || grapheme.includes('\uFE0F');
  }

  function splitWideParts(text: string): RenderedPart[] | null {
    if (!NON_ASCII_RE.test(text)) return null;

    const parts: RenderedPart[] = [];
    let normalBuf = '';
    let hasWide = false;

    const segments = segmenter ? segmenter.segment(text) : Array.from(text, (segment) => ({ segment }));
    for (const { segment } of segments) {
      if (isWideGrapheme(segment)) {
        hasWide = true;
        if (normalBuf) {
          parts.push({ text: normalBuf, wide: false });
          normalBuf = '';
        }
        parts.push({ text: segment, wide: true });
      } else {
        normalBuf += segment;
      }
    }

    if (!hasWide) return null;
    if (normalBuf) {
      parts.push({ text: normalBuf, wide: false });
    }
    return parts;
  }

  function rowSignature(runs: Run[]): string {
    if (runs.length === 0) return '';
    let sig = '';
    for (let i = 0; i < runs.length; i++) {
      const r = runs[i];
      sig += `${r.style}\x00${r.text}\x01`;
    }
    return sig;
  }

  function buildRowModel(runs: Run[], sig: string): RowModel {
    const rendered: RenderedRun[] = new Array(runs.length);
    for (let i = 0; i < runs.length; i++) {
      const r = runs[i];
      rendered[i] = {
        style: r.style,
        text: r.text,
        parts: splitWideParts(r.text),
      };
    }
    return { sig, runs: rendered };
  }

  let { snapshot, fontSize, cellWidth: externalCellWidth = null }: Props = $props();

  let probeEl = $state.raw<HTMLSpanElement | null>(null);
  let measuredCellWidth = $state<number | null>(null);

  // Non-reactive cache to preserve RowModel object identity for unchanged rows across frames.
  let prevRows: RowModel[] = [];

  const rowHeight = $derived(fontSize * ROW_HEIGHT_RATIO);
  const effectiveCellWidth = $derived(externalCellWidth ?? measuredCellWidth);

  const rows = $derived.by((): RowModel[] => {
    const lines = snapshot.lines;
    const next: RowModel[] = new Array(lines.length);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const sig = rowSignature(line);
      const prev = i < prevRows.length ? prevRows[i] : undefined;
      if (prev !== undefined && prev.sig === sig) {
        next[i] = prev;
      } else {
        next[i] = buildRowModel(line, sig);
      }
    }
    prevRows = next;
    return next;
  });

  const cursorPos = $derived.by(() => {
    const cur = snapshot.cursor;
    if (!cur) return null;
    const activeStart = Math.max(0, snapshot.lines.length - snapshot.rows);
    const maxCol = Math.max(0, snapshot.cols - 1);
    const maxRow = Math.max(0, snapshot.lines.length - 1);
    const x = Math.max(0, Math.min(maxCol, cur.x));
    const y = Math.max(0, Math.min(maxRow, activeStart + cur.y));
    return { x, y };
  });

  function measureProbe() {
    if (externalCellWidth !== null) return;
    const measured = measureProbeCell(probeEl, fontSize);
    if (measured) {
      measuredCellWidth = measured.width;
    }
  }

  onMount(() => {
    measureProbe();
    let active = true;
    document.fonts?.ready.then(() => {
      if (active) measureProbe();
    });
    return () => {
      active = false;
    };
  });

  $effect(() => {
    // Re-measure cell width whenever fontSize or externalCellWidth changes.
    void fontSize;
    void externalCellWidth;
    measureProbe();
  });
</script>

<div
  class="rex-grid"
  style:--rex-cols={snapshot.cols}
  style:--rex-font-size="{fontSize}px"
  style:--rex-row-h="{rowHeight}px"
  style:--rex-cell-w={effectiveCellWidth !== null ? `${effectiveCellWidth}px` : '1ch'}
  data-alternate={snapshot.alternate ? 'true' : undefined}
>
  {#if externalCellWidth === null}
    <span class="rex-probe" aria-hidden="true" bind:this={probeEl}>{CELL_PROBE_TEXT}</span>
  {/if}

  {#each rows as row, i (i)}
    <div class="rex-row">{#each row.runs as run}{#if run.parts}{#if run.style}<span style={run.style}>{#each run.parts as part}{#if part.wide}<span class="rex-wide">{part.text}</span>{:else}{part.text}{/if}{/each}</span>{:else}{#each run.parts as part}{#if part.wide}<span class="rex-wide">{part.text}</span>{:else}{part.text}{/if}{/each}{/if}{:else if run.style}<span style={run.style}>{run.text}</span>{:else}{run.text}{/if}{/each}</div>
  {/each}

  {#if cursorPos}
    <div
      class="rex-cursor"
      aria-hidden="true"
      style:--rex-cursor-x={cursorPos.x}
      style:--rex-cursor-y={cursorPos.y}
    ></div>
  {/if}
</div>

<style>
  .rex-grid {
    position: relative;
    width: calc(var(--rex-cols) * var(--rex-cell-w, 1ch));
    font-family: var(--rex-font-family, ui-monospace, 'SFMono-Regular', Menlo, Monaco, Consolas, monospace);
    font-size: var(--rex-font-size);
    line-height: var(--rex-row-h);
    color: var(--ink, #f0f3f6);
    background: var(--bg, #101215);
    font-variant-ligatures: none;
    font-kerning: none;
    font-feature-settings: 'liga' 0, 'calt' 0;
    tab-size: 8;
    user-select: text;
    -webkit-user-select: text;
  }

  .rex-grid ::selection {
    background: rgba(121, 223, 190, 0.28);
  }

  .rex-probe {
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
  }

  .rex-row {
    width: calc(var(--rex-cols) * var(--rex-cell-w, 1ch));
    height: var(--rex-row-h);
    line-height: var(--rex-row-h);
    white-space: pre;
    overflow: hidden;
    contain: layout style;
  }

  .rex-wide {
    display: inline-block;
    width: calc(var(--rex-cell-w, 1ch) * 2);
    height: var(--rex-row-h);
    line-height: var(--rex-row-h);
    text-align: center;
    vertical-align: top;
    overflow: visible;
  }

  .rex-cursor {
    position: absolute;
    left: calc(var(--rex-cursor-x) * var(--rex-cell-w, 1ch));
    top: calc(var(--rex-cursor-y) * var(--rex-row-h));
    width: var(--rex-cell-w, 1ch);
    height: var(--rex-row-h);
    background: rgba(121, 223, 190, 0.42);
    outline: 1px solid rgba(121, 223, 190, 0.85);
    outline-offset: -1px;
    pointer-events: none;
    user-select: none;
    -webkit-user-select: none;
  }
</style>

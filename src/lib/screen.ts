import type { Grid, Rex, Target } from './rex';

export interface Frame extends Grid {
  vt: string;
}

export type Render = (frame: Frame) => Promise<void>;

export interface ScreenOptions {
  paceMs?: number;
  interactivePaceMs?: number;
  interactiveWindowMs?: number;
  tailBytes?: number;
  maxBlobReads?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (id: unknown) => void;
}

interface QueuedFrame {
  gen: number;
  frame: Frame;
}

const DEFAULT_PACE_MS = 100;
const DEFAULT_INTERACTIVE_PACE_MS = 20;
const DEFAULT_INTERACTIVE_WINDOW_MS = 1000;
const DEFAULT_TAIL_BYTES = 49_152;
const DEFAULT_MAX_BLOB_READS = 64;

const utf8Encoder = new TextEncoder();

function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

function countLeadingReplacementChars(text: string): number {
  let count = 0;
  while (count < text.length && text.charCodeAt(count) === 0xfffd) {
    count++;
  }
  return count;
}

const LEADING_MODES_RE = /^(?:\x1b\[\??\d+(?:;\d+)*[hl])+/;

function extractLeadingModes(content: string): string {
  const match = LEADING_MODES_RE.exec(content);
  return match ? match[0] : '';
}

function countLines(text: string): number {
  if (text.length === 0) return 0;
  let lines = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 0x0a) lines++;
  }
  return lines;
}

function trimTailToCleanBoundary(raw: string, jumped: boolean): string | null {
  if (!jumped) return raw;
  const firstNewline = raw.indexOf('\n');
  if (firstNewline >= 0 && firstNewline + 1 < raw.length) {
    return raw.slice(firstNewline + 1);
  }
  return null;
}

function isBlobNotFound(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const code = (error as { code?: unknown }).code;
  if (code === 'not_found') return true;
  if (error instanceof Error && /\bnot_found\b/i.test(error.message)) {
    return true;
  }
  return false;
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function sameFrame(a: Frame | null, b: Frame): boolean {
  return a !== null && a.cols === b.cols && a.rows === b.rows && a.vt === b.vt;
}

export class Screen {
  private readonly rex: Rex;
  private readonly target: Target;
  private readonly render: Render;
  private readonly onReady: () => void;
  private readonly onFailed: (error: Error) => void;

  private readonly paceMs: number;
  private readonly interactivePaceMs: number;
  private readonly interactiveWindowMs: number;
  private readonly tailBytes: number;
  private readonly maxBlobReads: number;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (id: unknown) => void;

  private grid: Grid | null = null;
  private gridGen = 0;
  private readyGen = 0;

  private dirty = false;
  private capturing = false;
  private paceTimer: unknown = null;
  private lastCaptureStartMs = Number.NEGATIVE_INFINITY;
  private interactiveUntilMs = Number.NEGATIVE_INFINITY;

  private rendering = false;
  private pendingRender: QueuedFrame | null = null;
  private lastRendered: Frame | null = null;

  private stopped = false;

  constructor(
    rex: Rex,
    target: Target,
    render: Render,
    ready: () => void,
    failed: (error: Error) => void,
    options?: ScreenOptions,
  ) {
    this.rex = rex;
    this.target = target;
    this.render = render;
    this.onReady = ready;
    this.onFailed = failed;

    this.paceMs = options?.paceMs ?? DEFAULT_PACE_MS;
    this.interactivePaceMs =
      options?.interactivePaceMs ?? DEFAULT_INTERACTIVE_PACE_MS;
    this.interactiveWindowMs =
      options?.interactiveWindowMs ?? DEFAULT_INTERACTIVE_WINDOW_MS;
    this.tailBytes = options?.tailBytes ?? DEFAULT_TAIL_BYTES;
    this.maxBlobReads = options?.maxBlobReads ?? DEFAULT_MAX_BLOB_READS;
    this.now = options?.now ?? (() => Date.now());
    this.setTimer = options?.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer =
      options?.clearTimer ??
      ((id) => clearTimeout(id as ReturnType<typeof setTimeout>));
  }

  refresh(grid?: Grid): void {
    if (this.stopped) return;

    const explicitGrid = grid !== undefined;
    if (explicitGrid) {
      this.grid = {
        cols: Math.max(1, Math.floor(grid.cols)),
        rows: Math.max(1, Math.floor(grid.rows)),
      };
      this.gridGen++;
      this.pendingRender = null;
    }

    this.dirty = true;
    if (!this.grid) return;

    if (explicitGrid && this.paceTimer !== null) {
      this.clearTimer(this.paceTimer);
      this.paceTimer = null;
    }

    this.scheduleCapture(explicitGrid);
  }

  interact(): void {
    if (this.stopped) return;
    this.interactiveUntilMs = this.now() + this.interactiveWindowMs;

    // Prioritize an existing dirty pacing timer without triggering speculative captures.
    if (this.paceTimer !== null && this.dirty && !this.capturing && this.grid) {
      this.clearTimer(this.paceTimer);
      this.paceTimer = null;
      this.scheduleCapture(false);
    }
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.dirty = false;
    this.pendingRender = null;
    if (this.paceTimer !== null) {
      this.clearTimer(this.paceTimer);
      this.paceTimer = null;
    }
  }

  private currentPaceMs(): number {
    if (this.now() < this.interactiveUntilMs) {
      return Math.min(this.paceMs, this.interactivePaceMs);
    }
    return this.paceMs;
  }

  private scheduleCapture(immediate: boolean): void {
    if (this.stopped || this.capturing || !this.dirty || !this.grid) return;
    if (this.paceTimer !== null) return;

    const pace = this.currentPaceMs();
    if (!immediate && pace > 0 && Number.isFinite(this.lastCaptureStartMs)) {
      const elapsed = this.now() - this.lastCaptureStartMs;
      const waitMs = pace - elapsed;
      if (waitMs > 0) {
        this.paceTimer = this.setTimer(() => {
          this.paceTimer = null;
          this.scheduleCapture(true);
        }, waitMs);
        return;
      }
    }

    void this.runCapture();
  }

  private async runCapture(): Promise<void> {
    if (this.stopped || this.capturing || !this.dirty || !this.grid) return;
    this.capturing = true;
    let lastCaptureGen = this.gridGen;

    try {
      while (!this.stopped && this.dirty && this.grid) {
        this.dirty = false;
        const captureGen = this.gridGen;
        lastCaptureGen = captureGen;
        const captureGrid = this.grid;
        this.lastCaptureStartMs = this.now();

        const vt = await this.captureVt(captureGrid.rows);
        if (this.stopped) return;

        // Discard frame if an explicit grid update arrived while capturing.
        if (captureGen !== this.gridGen) {
          continue;
        }

        const frame: Frame = {
          cols: captureGrid.cols,
          rows: captureGrid.rows,
          vt,
        };

        // Skip redundant render when already ready at this grid and output is unchanged.
        if (
          this.readyGen === captureGen &&
          !this.rendering &&
          this.pendingRender === null &&
          sameFrame(this.lastRendered, frame)
        ) {
          // Still check if another dirty signal arrived during capture.
        } else {
          this.enqueueRender({ gen: captureGen, frame });
        }

        if (this.dirty) {
          const immediate = this.gridGen !== captureGen;
          if (!immediate && this.currentPaceMs() > 0) {
            break;
          }
        }
      }
    } catch (error) {
      if (!this.stopped) {
        this.fail(toError(error));
      }
    } finally {
      this.capturing = false;
      if (!this.stopped && this.dirty && this.grid) {
        this.scheduleCapture(this.gridGen !== lastCaptureGen);
      }
    }
  }

  private async captureVt(rows: number): Promise<string> {
    for (let attempt = 1; attempt <= 2; attempt++) {
      const formatted = await this.rex.format(this.target);
      if (this.stopped) return '';

      if (formatted.id === undefined || formatted.id === null) {
        return formatted.content;
      }

      const total = formatted.total;
      if (total === undefined || total <= 0) {
        throw new Error('terminal snapshot size unknown');
      }

      try {
        return await this.readBoundedTail(formatted.id, formatted.content, total, rows);
      } catch (error) {
        if (attempt === 1 && !this.stopped && isBlobNotFound(error)) {
          continue;
        }
        throw error;
      }
    }
    throw new Error('terminal snapshot capture failed');
  }

  private async readBoundedTail(
    blobId: number,
    firstContent: string,
    totalBytes: number,
    rows: number,
  ): Promise<string> {
    const leadingModes = extractLeadingModes(firstContent);
    let readsRemaining = Math.max(1, this.maxBlobReads);
    let windowBytes = Math.max(1, this.tailBytes);

    while (readsRemaining > 0) {
      const jumped = totalBytes > windowBytes;
      const chunks: string[] = [];
      let offset: number;

      if (jumped) {
        offset = totalBytes - windowBytes;
      } else {
        chunks.push(firstContent);
        offset = utf8ByteLength(firstContent);
        if (offset >= totalBytes) {
          return firstContent;
        }
      }

      let reachedEof = false;
      let passRead = 0;
      while (readsRemaining > 0) {
        if (this.stopped) return '';
        readsRemaining--;
        passRead++;

        const page = await this.rex.blob(this.target, blobId, offset);
        if (this.stopped) return '';

        const chunk = page.content;
        if (chunk.length > 0) {
          chunks.push(chunk);
          // When jumping mid-UTF-8 sequence, Rex emits U+FFFD (3 UTF-8 bytes) per orphaned
          // continuation byte (1 raw byte). Subtract 2 bytes per leading U+FFFD to stay aligned.
          const leadingReplacements =
            passRead === 1 && jumped ? countLeadingReplacementChars(chunk) : 0;
          const rawConsumed = utf8ByteLength(chunk) - leadingReplacements * 2;
          offset += Math.max(1, rawConsumed);
        }

        if (page.eof) {
          reachedEof = true;
          break;
        }
        if (chunk.length === 0) {
          throw new Error('unexpected empty non-EOF blob_read chunk');
        }
      }

      if (this.stopped) return '';
      if (!reachedEof) {
        throw new Error('terminal output too large to restore');
      }

      const raw = chunks.join('');
      if (!jumped) {
        return raw;
      }

      const trimmed = trimTailToCleanBoundary(raw, true);
      if (trimmed !== null && countLines(trimmed) >= rows) {
        return leadingModes + trimmed;
      }

      windowBytes = Math.min(totalBytes, windowBytes * 2);
    }

    throw new Error('terminal output too large to restore cleanly');
  }

  private enqueueRender(item: QueuedFrame): void {
    if (this.stopped) return;
    if (this.rendering) {
      this.pendingRender = item;
      return;
    }
    void this.drainRender(item);
  }

  private async drainRender(first: QueuedFrame): Promise<void> {
    this.rendering = true;
    let current: QueuedFrame | null = first;

    try {
      while (current !== null && !this.stopped) {
        if (current.gen === this.gridGen) {
          await this.render(current.frame);
          if (this.stopped) return;
          this.lastRendered = current.frame;
          if (current.gen === this.gridGen && this.readyGen !== this.gridGen) {
            this.readyGen = this.gridGen;
            this.onReady();
          }
        }
        current = this.pendingRender;
        this.pendingRender = null;
      }
    } catch (error) {
      if (!this.stopped) {
        this.fail(toError(error));
      }
    } finally {
      this.rendering = false;
    }
  }

  private fail(error: Error): void {
    this.stop();
    this.onFailed(error);
  }
}

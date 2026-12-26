import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Screen, type Frame, type ScreenOptions } from '../src/lib/screen';
import type { Grid, Rex, Target } from '../src/lib/rex';

const TARGET: Target = {
  hostId: 'host-1',
  sessionId: 'sess-1',
  windowId: 'win-1',
  blockId: 'blk-1',
};

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
}

class FakeClock {
  time = 0;
  private nextId = 1;
  private timers = new Map<number, { at: number; fn: () => void }>();

  get pendingCount(): number {
    return this.timers.size;
  }

  options(extra?: Partial<ScreenOptions>): ScreenOptions {
    return {
      now: () => this.time,
      setTimer: (fn, ms) => {
        const id = this.nextId++;
        this.timers.set(id, { at: this.time + ms, fn });
        return id;
      },
      clearTimer: (id) => {
        this.timers.delete(id as number);
      },
      ...extra,
    };
  }

  advance(ms: number): void {
    const targetTime = this.time + ms;
    while (true) {
      let earliestId: number | null = null;
      let earliestAt = Number.POSITIVE_INFINITY;
      for (const [id, entry] of this.timers) {
        if (entry.at <= targetTime && entry.at < earliestAt) {
          earliestAt = entry.at;
          earliestId = id;
        }
      }
      if (earliestId === null) break;
      const entry = this.timers.get(earliestId)!;
      this.timers.delete(earliestId);
      this.time = entry.at;
      entry.fn();
    }
    this.time = targetTime;
  }
}

type FormatResult = { content: string; id?: number; total?: number };
type BlobResult = { content: string; eof?: boolean };

function makeRex(handlers: {
  format: (t: Target) => Promise<FormatResult>;
  blob?: (t: Target, id: number, offset: number) => Promise<BlobResult>;
}): Rex {
  return {
    hostId: TARGET.hostId,
    clientId: 'client-1',
    list: async () => [],
    attach: async () => {},
    size: async () => ({ cols: 80, rows: 24 }),
    data: async () => ({ close: () => {} }),
    resize: async () => {},
    take: async () => {},
    release: async () => {},
    write: async () => {},
    paste: async () => {},
    wheel: async () => {},
    format: handlers.format,
    blob:
      handlers.blob ??
      (async () => {
        throw new Error('unexpected blob call');
      }),
    close: () => {},
  };
}

describe('Screen', () => {
  it('waits for explicit grid, renders authoritative frame, and signals ready only after render resolves', async () => {
    const clock = new FakeClock();
    const renderGate = deferred<void>();
    const rendered: Frame[] = [];
    let readyCount = 0;
    const errors: Error[] = [];
    let formatCalls = 0;

    const rex = makeRex({
      format: async () => {
        formatCalls++;
        return { content: 'hello\r\n$ ' };
      },
    });

    const screen = new Screen(
      rex,
      TARGET,
      async (frame) => {
        rendered.push(frame);
        await renderGate.promise;
      },
      () => readyCount++,
      (err) => errors.push(err),
      clock.options(),
    );

    // Dirty signal before initial grid should not capture yet.
    screen.refresh();
    await flushMicrotasks();
    assert.equal(formatCalls, 0);

    // Explicit initial grid triggers immediate capture.
    screen.refresh({ cols: 56, rows: 28 });
    await flushMicrotasks();

    assert.equal(formatCalls, 1);
    assert.deepEqual(rendered, [{ cols: 56, rows: 28, vt: 'hello\r\n$ ' }]);
    assert.equal(readyCount, 0);

    renderGate.resolve();
    await flushMicrotasks();

    assert.equal(readyCount, 1);
    assert.deepEqual(errors, []);
    assert.equal(clock.pendingCount, 0);
  });

  it('coalesces dirty refreshes during capture and pacing wait with no idle polling', async () => {
    const clock = new FakeClock();
    const formatGates = [deferred<FormatResult>(), deferred<FormatResult>(), deferred<FormatResult>()];
    let formatIndex = 0;
    const rendered: Frame[] = [];
    let readyCount = 0;

    const rex = makeRex({
      format: () => formatGates[formatIndex++]!.promise,
    });

    const screen = new Screen(
      rex,
      TARGET,
      async (frame) => {
        rendered.push(frame);
      },
      () => readyCount++,
      (err) => {
        throw err;
      },
      clock.options({ paceMs: 100 }),
    );

    screen.refresh({ cols: 80, rows: 24 });
    await flushMicrotasks();
    assert.equal(formatIndex, 1);

    // Burst of dirty notifications while first capture is in flight.
    screen.refresh();
    screen.refresh();
    screen.refresh();

    formatGates[0]!.resolve({ content: 'frame-1' });
    await flushMicrotasks();

    assert.equal(rendered.length, 1);
    assert.equal(rendered[0]!.vt, 'frame-1');
    assert.equal(readyCount, 1);
    assert.equal(formatIndex, 1); // Waiting for 100ms pace.
    assert.equal(clock.pendingCount, 1);

    // Additional dirty signals during pacing window coalesce into same timer.
    clock.advance(50);
    screen.refresh();
    screen.refresh();
    await flushMicrotasks();
    assert.equal(formatIndex, 1);
    assert.equal(clock.pendingCount, 1);

    clock.advance(50);
    await flushMicrotasks();
    assert.equal(formatIndex, 2);

    formatGates[1]!.resolve({ content: 'frame-2' });
    await flushMicrotasks();
    assert.equal(rendered.length, 2);
    assert.equal(rendered[1]!.vt, 'frame-2');
    assert.equal(readyCount, 1); // Already ready for this grid.
    assert.equal(clock.pendingCount, 0); // No idle polling!

    // After being idle >= paceMs, next dirty refresh runs immediately.
    clock.advance(100);
    screen.refresh();
    await flushMicrotasks();
    assert.equal(formatIndex, 3);
    formatGates[2]!.resolve({ content: 'frame-2' }); // Identical output -> skip redundant render.
    await flushMicrotasks();
    assert.equal(rendered.length, 2);
    assert.equal(clock.pendingCount, 0);
  });

  it('serializes render completion and keeps at most one newer pending screen', async () => {
    const clock = new FakeClock();
    let captureNum = 0;
    const renderGates: Deferred<void>[] = [];
    const startedFrames: string[] = [];
    let activeRenders = 0;
    let maxConcurrentRenders = 0;
    let readyCount = 0;

    const rex = makeRex({
      format: async () => ({ content: `v${++captureNum}` }),
    });

    const screen = new Screen(
      rex,
      TARGET,
      async (frame) => {
        activeRenders++;
        maxConcurrentRenders = Math.max(maxConcurrentRenders, activeRenders);
        startedFrames.push(frame.vt);
        const gate = deferred<void>();
        renderGates.push(gate);
        try {
          await gate.promise;
        } finally {
          activeRenders--;
        }
      },
      () => readyCount++,
      (err) => {
        throw err;
      },
      clock.options({ paceMs: 100 }),
    );

    screen.refresh({ cols: 80, rows: 24 });
    await flushMicrotasks();
    assert.deepEqual(startedFrames, ['v1']);
    assert.equal(readyCount, 0);

    // Produce v2, v3, v4 while v1 render is still in flight.
    for (let i = 0; i < 3; i++) {
      clock.advance(100);
      screen.refresh();
      await flushMicrotasks();
    }

    assert.equal(captureNum, 4);
    assert.deepEqual(startedFrames, ['v1']); // v1 still in flight, v2 and v3 dropped, v4 pending.

    renderGates[0]!.resolve();
    await flushMicrotasks();

    assert.equal(readyCount, 1);
    assert.deepEqual(startedFrames, ['v1', 'v4']); // Only latest pending screen rendered!

    renderGates[1]!.resolve();
    await flushMicrotasks();
    assert.equal(maxConcurrentRenders, 1);
    assert.equal(readyCount, 1);
  });

  it('invalidates older readiness on explicit grid change during capture, render, or pacing', async () => {
    const clock = new FakeClock();
    const formatGates = [
      deferred<FormatResult>(),
      deferred<FormatResult>(),
      deferred<FormatResult>(),
    ];
    let formatIndex = 0;
    const renderGates: Deferred<void>[] = [];
    const rendered: Frame[] = [];
    let readyCount = 0;

    const rex = makeRex({
      format: () => formatGates[formatIndex++]!.promise,
    });

    const screen = new Screen(
      rex,
      TARGET,
      async (frame) => {
        rendered.push(frame);
        const gate = deferred<void>();
        renderGates.push(gate);
        await gate.promise;
      },
      () => readyCount++,
      (err) => {
        throw err;
      },
      clock.options({ paceMs: 100 }),
    );

    // 1. Explicit grid change while capture 1 is in flight discards capture 1 and captures grid 2 immediately.
    screen.refresh({ cols: 80, rows: 24 });
    await flushMicrotasks();
    assert.equal(formatIndex, 1);

    screen.refresh({ cols: 56, rows: 28 });
    formatGates[0]!.resolve({ content: 'stale-80x24' });
    await flushMicrotasks();

    assert.equal(rendered.length, 0);
    assert.equal(readyCount, 0);
    assert.equal(formatIndex, 2);

    formatGates[1]!.resolve({ content: 'fresh-56x28' });
    await flushMicrotasks();
    assert.deepEqual(rendered, [{ cols: 56, rows: 28, vt: 'fresh-56x28' }]);
    assert.equal(readyCount, 0);

    // 2. Explicit same-size grid refresh while render(56x28) is in flight suppresses old readiness.
    screen.refresh({ cols: 56, rows: 28 });
    await flushMicrotasks();
    assert.equal(formatIndex, 3); // Bypassed paceMs!

    renderGates[0]!.resolve();
    await flushMicrotasks();
    assert.equal(readyCount, 0); // Old render must NOT mark new explicit grid ready.

    formatGates[2]!.resolve({ content: 'fresh-56x28' });
    await flushMicrotasks();
    assert.equal(rendered.length, 2);
    renderGates[1]!.resolve();
    await flushMicrotasks();
    assert.equal(readyCount, 1);
  });

  it('reads full truncated blob using UTF-8 byte offsets when total fits within tail budget', async () => {
    const clock = new FakeClock();
    const encoder = new TextEncoder();
    const part1 = 'héllo 🚀 '; // UTF-8 bytes > JS string length!
    const part2 = '日本語\n';
    const part3 = 'done\r\n';
    const full = part1 + part2 + part3;
    const total = encoder.encode(full).byteLength;

    const blobOffsets: number[] = [];
    const rendered: Frame[] = [];
    let readyCount = 0;

    const rex = makeRex({
      format: async () => ({ content: part1, id: 7, total }),
      blob: async (_t, id, offset) => {
        assert.equal(id, 7);
        blobOffsets.push(offset);
        if (offset === encoder.encode(part1).byteLength) {
          return { content: part2, eof: false };
        }
        if (offset === encoder.encode(part1 + part2).byteLength) {
          return { content: part3, eof: true };
        }
        throw new Error(`unexpected offset ${offset}`);
      },
    });

    const screen = new Screen(
      rex,
      TARGET,
      async (frame) => {
        rendered.push(frame);
      },
      () => readyCount++,
      (err) => {
        throw err;
      },
      clock.options({ tailBytes: 49_152 }),
    );

    screen.refresh({ cols: 80, rows: 24 });
    await flushMicrotasks();

    assert.deepEqual(blobOffsets, [
      encoder.encode(part1).byteLength,
      encoder.encode(part1 + part2).byteLength,
    ]);
    assert.equal(rendered.length, 1);
    assert.equal(rendered[0]!.vt, full);
    assert.equal(readyCount, 1);
  });

  it('jumps to bounded recent tail on large blobs, compensates mid-UTF-8 U+FFFD, and trims to clean line boundary', async () => {
    const clock = new FakeClock();
    const encoder = new TextEncoder();

    // Construct raw UTF-8 blob > tailBytes where jump lands mid-4-byte emoji.
    // Prefix: 20 bytes, then 4-byte emoji '😀' at bytes 20..23, then 'mid\nline2\nline3\r\n'.
    const prefix = '01234567890123456789'; // 20 bytes
    const tailText = '😀mid\nline2\nline3\r\n';
    const rawBytes = encoder.encode(prefix + tailText);
    const total = rawBytes.byteLength;
    // Choose tailBytes so total - tailBytes = 21 (byte 1 of '😀', leaving 3 continuation bytes).
    const tailBytes = total - 21;

    const blobOffsets: number[] = [];
    const rendered: Frame[] = [];
    let readyCount = 0;

    // Simulate Rex splitting into two pages:
    // Page 1 starts at raw offset 21 (3 orphaned continuation bytes -> "\uFFFD\uFFFD\uFFFD") + "mid\nli"
    // Page 2 starts at raw offset 21 + 3 + 6 = 30 -> "ne2\nline3\r\n"
    const page1RawLen = 3 + encoder.encode('mid\nli').byteLength; // 9 raw bytes
    const expectedPage2Offset = 21 + page1RawLen;

    const rex = makeRex({
      format: async () => ({ content: '01234', id: 42, total }),
      blob: async (_t, id, offset) => {
        assert.equal(id, 42);
        blobOffsets.push(offset);
        if (offset === 21) {
          return { content: '\uFFFD\uFFFD\uFFFDmid\nli', eof: false };
        }
        if (offset === expectedPage2Offset) {
          return { content: 'ne2\nline3\r\n', eof: true };
        }
        throw new Error(`unexpected offset ${offset}`);
      },
    });

    const screen = new Screen(
      rex,
      TARGET,
      async (frame) => {
        rendered.push(frame);
      },
      () => readyCount++,
      (err) => {
        throw err;
      },
      clock.options({ tailBytes }),
    );

    screen.refresh({ cols: 56, rows: 3 });
    await flushMicrotasks();

    assert.deepEqual(blobOffsets, [21, expectedPage2Offset]);
    assert.equal(rendered.length, 1);
    assert.equal(rendered[0]!.vt, 'line2\nline3\r\n');
    assert.equal(readyCount, 1);
  });

  it('preserves initial mode flags (alt/hidden) from firstContent when jumping over huge history', async () => {
    const clock = new FakeClock();
    const encoder = new TextEncoder();
    const modes = '\x1b[?1h\x1b[?25l\x1b[?1049h';
    const history = Array.from({ length: 40 }, (_, i) => `hist-${i}\r\n`).join('');
    const active = 'row1\r\nrow2\r\nrow3\r\nrow4\x1b[4;5H';
    const full = modes + history + active;
    const rawBytes = encoder.encode(full);
    const total = rawBytes.byteLength;
    const firstContent = full.slice(0, 80);

    const rendered: Frame[] = [];
    let readyCount = 0;

    const rex = makeRex({
      format: async () => ({ content: firstContent, id: 11, total }),
      blob: async (_t, id, offset) => {
        assert.equal(id, 11);
        const slice = new TextDecoder().decode(rawBytes.slice(offset));
        return { content: slice, eof: true };
      },
    });

    const screen = new Screen(
      rex,
      TARGET,
      async (frame) => {
        rendered.push(frame);
      },
      () => readyCount++,
      (err) => {
        throw err;
      },
      clock.options({ tailBytes: 100 }),
    );

    screen.refresh({ cols: 80, rows: 4 });
    await flushMicrotasks();

    assert.equal(rendered.length, 1);
    assert.equal(readyCount, 1);
    assert.ok(rendered[0]!.vt.startsWith(modes), 'must preserve leading mode flags');
    assert.ok(rendered[0]!.vt.endsWith(active), 'must preserve complete active grid and cursor');
    assert.ok(rendered[0]!.vt.length < full.length, 'must still skip older history');
  });

  it('expands bounded tail backwards until complete active grid is captured', async () => {
    const clock = new FakeClock();
    const encoder = new TextEncoder();
    const modes = '\x1b[?25l';
    const history = Array.from({ length: 30 }, (_, i) => `h-${String(i).padStart(2, '0')}-padding-text\r\n`).join('');
    const activeRows = [
      'active-row-1-xxxxxxxxxxxxxxxxxxxxxxxx',
      'active-row-2-xxxxxxxxxxxxxxxxxxxxxxxx',
      'active-row-3-xxxxxxxxxxxxxxxxxxxxxxxx',
      'active-row-4-xxxxxxxxxxxxxxxxxxxxxxxx\x1b[4;1H',
    ];
    const active = activeRows.join('\r\n');
    const full = modes + history + active;
    const rawBytes = encoder.encode(full);
    const total = rawBytes.byteLength;
    const firstContent = full.slice(0, 64);

    const blobOffsets: number[] = [];
    const rendered: Frame[] = [];
    let readyCount = 0;

    const rex = makeRex({
      format: async () => ({ content: firstContent, id: 12, total }),
      blob: async (_t, id, offset) => {
        assert.equal(id, 12);
        blobOffsets.push(offset);
        const end = Math.min(rawBytes.byteLength, offset + 120);
        return {
          content: new TextDecoder().decode(rawBytes.slice(offset, end)),
          eof: end >= rawBytes.byteLength,
        };
      },
    });

    const screen = new Screen(
      rex,
      TARGET,
      async (frame) => {
        rendered.push(frame);
      },
      () => readyCount++,
      (err) => {
        throw err;
      },
      // Initial 90-byte window covers fewer than 4 active rows; doubling to 180 captures all 4.
      clock.options({ tailBytes: 90, maxBlobReads: 16 }),
    );

    screen.refresh({ cols: 80, rows: 4 });
    await flushMicrotasks();

    assert.equal(blobOffsets[0], total - 90);
    assert.ok(blobOffsets.includes(total - 180), 'must expand tail window backwards');
    assert.equal(rendered.length, 1);
    assert.equal(readyCount, 1);
    assert.ok(rendered[0]!.vt.startsWith(modes), 'must preserve leading hidden-cursor mode');
    for (const row of activeRows) {
      assert.ok(rendered[0]!.vt.includes(row), `missing active row: ${row}`);
    }
  });

  it('does not treat a partial jumped screen as ready when bounded reads are exhausted', async () => {
    const clock = new FakeClock();
    const encoder = new TextEncoder();
    const history = Array.from({ length: 100 }, (_, i) => `line-${i}-` + 'x'.repeat(80) + '\r\n').join('');
    const rawBytes = encoder.encode(history + 'last\x1b[24;5H');
    const total = rawBytes.byteLength;

    const rendered: Frame[] = [];
    const errors: Error[] = [];
    let readyCount = 0;

    const rex = makeRex({
      format: async () => ({ content: history.slice(0, 64), id: 13, total }),
      blob: async (_t, _id, offset) => {
        const end = Math.min(rawBytes.byteLength, offset + 120);
        return {
          content: new TextDecoder().decode(rawBytes.slice(offset, end)),
          eof: end >= rawBytes.byteLength,
        };
      },
    });

    const screen = new Screen(
      rex,
      TARGET,
      async (frame) => {
        rendered.push(frame);
      },
      () => readyCount++,
      (err) => errors.push(err),
      // 24 rows need ~2200 bytes, impossible within tailBytes=120 and maxBlobReads=3.
      clock.options({ tailBytes: 120, maxBlobReads: 3 }),
    );

    screen.refresh({ cols: 80, rows: 24 });
    await flushMicrotasks();

    assert.equal(rendered.length, 0);
    assert.equal(readyCount, 0);
    assert.equal(errors.length, 1);
    assert.match(errors[0]!.message, /too large to restore/);
  });

  it('retries format once when blob_read reports not_found, and fails cleanly on unrecoverable errors', async () => {
    const clock = new FakeClock();
    let formatAttempt = 0;
    const rendered: Frame[] = [];
    let readyCount = 0;

    const rex = makeRex({
      format: async () => {
        formatAttempt++;
        if (formatAttempt === 1) {
          return { content: 'old', id: 1, total: 100 };
        }
        return { content: 'recovered-screen' };
      },
      blob: async () => {
        const err = new Error('not_found: blob expired') as Error & { code?: string };
        err.code = 'not_found';
        throw err;
      },
    });

    const screen = new Screen(
      rex,
      TARGET,
      async (frame) => {
        rendered.push(frame);
      },
      () => readyCount++,
      (err) => {
        throw err;
      },
      clock.options(),
    );

    screen.refresh({ cols: 80, rows: 24 });
    await flushMicrotasks();

    assert.equal(formatAttempt, 2);
    assert.deepEqual(rendered, [{ cols: 80, rows: 24, vt: 'recovered-screen' }]);
    assert.equal(readyCount, 1);
  });

  it('fails cleanly instead of rendering corrupted tail when jumped output has no newline boundary', async () => {
    const clock = new FakeClock();
    const rendered: Frame[] = [];
    const errors: Error[] = [];
    let readyCount = 0;

    const rex = makeRex({
      format: async () => ({ content: 'xxxx', id: 9, total: 500 }),
      blob: async () => ({ content: 'a'.repeat(50), eof: true }),
    });

    const screen = new Screen(
      rex,
      TARGET,
      async (frame) => {
        rendered.push(frame);
      },
      () => readyCount++,
      (err) => errors.push(err),
      clock.options({ tailBytes: 50, maxBlobReads: 2 }),
    );

    screen.refresh({ cols: 80, rows: 24 });
    await flushMicrotasks();

    assert.equal(rendered.length, 0);
    assert.equal(readyCount, 0);
    assert.equal(errors.length, 1);
    assert.match(errors[0]!.message, /restore cleanly/);
  });

  it('stop cancels timers and suppresses late capture, render, ready, and error callbacks', async () => {
    const clock = new FakeClock();
    const formatGate = deferred<FormatResult>();
    const rendered: Frame[] = [];
    const errors: Error[] = [];
    let readyCount = 0;

    const rex = makeRex({
      format: () => formatGate.promise,
    });

    const screen = new Screen(
      rex,
      TARGET,
      async (frame) => {
        rendered.push(frame);
      },
      () => readyCount++,
      (err) => errors.push(err),
      clock.options(),
    );

    screen.refresh({ cols: 80, rows: 24 });
    await flushMicrotasks();

    screen.stop();
    formatGate.reject(new Error('late rpc failure'));
    await flushMicrotasks();

    assert.equal(rendered.length, 0);
    assert.equal(readyCount, 0);
    assert.equal(errors.length, 0);
    assert.equal(clock.pendingCount, 0);

    // Further refresh calls after stop are ignored.
    const grid: Grid = { cols: 40, rows: 20 };
    screen.refresh(grid);
    await flushMicrotasks();
    assert.equal(rendered.length, 0);
  });

  it('stops and reports failure if render rejects', async () => {
    const clock = new FakeClock();
    const errors: Error[] = [];
    let readyCount = 0;

    const rex = makeRex({
      format: async () => ({ content: 'ok' }),
    });

    const screen = new Screen(
      rex,
      TARGET,
      async () => {
        throw new Error('render failed');
      },
      () => readyCount++,
      (err) => errors.push(err),
      clock.options(),
    );

    screen.refresh({ cols: 80, rows: 24 });
    await flushMicrotasks();

    assert.equal(readyCount, 0);
    assert.equal(errors.length, 1);
    assert.equal(errors[0]!.message, 'render failed');
  });

  it('interact() never starts speculative captures when idle or stopped', async () => {
    const clock = new FakeClock();
    let formatCalls = 0;

    const rex = makeRex({
      format: async () => {
        formatCalls++;
        return { content: `v${formatCalls}` };
      },
    });

    const screen = new Screen(
      rex,
      TARGET,
      async () => {},
      () => {},
      (err) => {
        throw err;
      },
      clock.options({ paceMs: 100, interactivePaceMs: 20, interactiveWindowMs: 500 }),
    );

    // Before grid is known.
    screen.interact();
    await flushMicrotasks();
    assert.equal(formatCalls, 0);
    assert.equal(clock.pendingCount, 0);

    // After initial capture completes and screen is idle.
    screen.refresh({ cols: 80, rows: 24 });
    await flushMicrotasks();
    assert.equal(formatCalls, 1);
    assert.equal(clock.pendingCount, 0);

    screen.interact();
    await flushMicrotasks();
    assert.equal(formatCalls, 1);
    assert.equal(clock.pendingCount, 0);

    // After stop.
    screen.stop();
    screen.interact();
    await flushMicrotasks();
    assert.equal(formatCalls, 1);
    assert.equal(clock.pendingCount, 0);
  });

  it('uses start-to-start interactive pacing (~20ms) during typing and avoids post-capture dead wait', async () => {
    const clock = new FakeClock();
    const gates = [
      deferred<FormatResult>(),
      deferred<FormatResult>(),
      deferred<FormatResult>(),
      deferred<FormatResult>(),
    ];
    let formatCalls = 0;
    const captureStartTimes: number[] = [];

    const rex = makeRex({
      format: () => {
        captureStartTimes.push(clock.time);
        return gates[formatCalls++]!.promise;
      },
    });

    const screen = new Screen(
      rex,
      TARGET,
      async () => {},
      () => {},
      (err) => {
        throw err;
      },
      clock.options({ paceMs: 100, interactivePaceMs: 20, interactiveWindowMs: 500 }),
    );

    // Initial capture at t=0.
    screen.refresh({ cols: 80, rows: 24 });
    await flushMicrotasks();
    gates[0]!.resolve({ content: 'prompt$ ' });
    await flushMicrotasks();
    assert.deepEqual(captureStartTimes, [0]);

    // User types at t=5 -> interact() enters interactive window, echo dirty arrives at t=10.
    clock.advance(5);
    screen.interact();
    clock.advance(5); // t=10
    screen.refresh();
    await flushMicrotasks();
    // Only 10ms elapsed since t=0, so waits 10ms more until t=20 (20ms start-to-start).
    assert.equal(formatCalls, 1);
    assert.equal(clock.pendingCount, 1);

    clock.advance(9); // t=19
    await flushMicrotasks();
    assert.equal(formatCalls, 1);

    clock.advance(1); // t=20
    await flushMicrotasks();
    assert.equal(formatCalls, 2);
    assert.deepEqual(captureStartTimes, [0, 20]);

    // Capture 2 takes 35ms (finishes at t=55) and dirty arrives during capture (at t=40).
    // Since elapsed (35ms) >= interactivePaceMs (20ms), capture 3 starts immediately at t=55 with 0ms wait.
    clock.advance(20); // t=40
    screen.refresh();
    clock.advance(15); // t=55
    gates[1]!.resolve({ content: 'prompt$ a' });
    await flushMicrotasks();

    assert.equal(formatCalls, 3);
    assert.deepEqual(captureStartTimes, [0, 20, 55]);
    assert.equal(clock.pendingCount, 0);

    // Capture 3 finishes fast at t=60 (5ms duration) with dirty arriving at t=58 -> waits 15ms to t=75.
    clock.advance(3); // t=58
    screen.refresh();
    clock.advance(2); // t=60
    gates[2]!.resolve({ content: 'prompt$ ab' });
    await flushMicrotasks();

    assert.equal(formatCalls, 3);
    assert.equal(clock.pendingCount, 1);
    clock.advance(14); // t=74
    await flushMicrotasks();
    assert.equal(formatCalls, 3);
    clock.advance(1); // t=75
    await flushMicrotasks();
    assert.equal(formatCalls, 4);
    assert.deepEqual(captureStartTimes, [0, 20, 55, 75]);

    gates[3]!.resolve({ content: 'prompt$ abc' });
    await flushMicrotasks();
    assert.equal(clock.pendingCount, 0);
  });

  it('interact() prioritizes an existing pending passive dirty timer and expires back to 100ms passive cap', async () => {
    const clock = new FakeClock();
    let formatCalls = 0;
    const captureStartTimes: number[] = [];

    const rex = makeRex({
      format: async () => {
        captureStartTimes.push(clock.time);
        return { content: `frame-${++formatCalls}` };
      },
    });

    const screen = new Screen(
      rex,
      TARGET,
      async () => {},
      () => {},
      (err) => {
        throw err;
      },
      clock.options({ paceMs: 100, interactivePaceMs: 20, interactiveWindowMs: 200 }),
    );

    // Capture 1 at t=0.
    screen.refresh({ cols: 80, rows: 24 });
    await flushMicrotasks();
    assert.deepEqual(captureStartTimes, [0]);

    // Passive dirty at t=5 schedules timer for t=100.
    clock.advance(5);
    screen.refresh();
    await flushMicrotasks();
    assert.equal(formatCalls, 1);
    assert.equal(clock.pendingCount, 1);

    // interact() at t=10 reprioritizes existing dirty timer to t=20 instead of waiting to t=100.
    clock.advance(5); // t=10
    screen.interact();
    await flushMicrotasks();
    assert.equal(formatCalls, 1);
    assert.equal(clock.pendingCount, 1);

    clock.advance(10); // t=20
    await flushMicrotasks();
    assert.deepEqual(captureStartTimes, [0, 20]);

    // Let interactive window expire (10 + 200 = 210). At t=250, capture 3 runs immediately (idle >= 100ms).
    clock.advance(230); // t=250
    screen.refresh();
    await flushMicrotasks();
    assert.deepEqual(captureStartTimes, [0, 20, 250]);

    // Passive dirty at t=260 must now respect passive 100ms cap (fires at t=350, not t=270).
    clock.advance(10); // t=260
    screen.refresh();
    await flushMicrotasks();
    clock.advance(20); // t=280
    await flushMicrotasks();
    assert.equal(formatCalls, 3);

    // Calling interact() at t=280 (>= 20ms since t=250) fires the pending dirty capture immediately!
    screen.interact();
    await flushMicrotasks();
    assert.deepEqual(captureStartTimes, [0, 20, 250, 280]);
    assert.equal(clock.pendingCount, 0);
  });
});

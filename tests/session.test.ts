import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { fitsCompose, Session, type ScreenHandle, type State } from '../src/lib/session';
import { RexError, type Grid, type Hooks, type Item, type Rex, type Size, type Stream, type Target } from '../src/lib/rex';
import type { Frame, Render } from '../src/lib/screen';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
}

class FakeClock {
  now = 0;
  private nextId = 1;
  private timers = new Map<number, { at: number; fn: () => void }>();

  setTimeout = (fn: () => void, ms: number): number => {
    const id = this.nextId++;
    this.timers.set(id, { at: this.now + ms, fn });
    return id;
  };

  clearTimeout = (id: unknown): void => {
    if (typeof id === 'number') {
      this.timers.delete(id);
    }
  };

  advance(ms: number): void {
    const target = this.now + ms;
    while (true) {
      let nextKey: number | null = null;
      let nextAt = Infinity;
      for (const [id, entry] of this.timers) {
        if (entry.at <= target && entry.at < nextAt) {
          nextAt = entry.at;
          nextKey = id;
        }
      }
      if (nextKey === null) break;
      const entry = this.timers.get(nextKey)!;
      this.timers.delete(nextKey);
      this.now = entry.at;
      entry.fn();
    }
    this.now = target;
  }

  pendingCount(): number {
    return this.timers.size;
  }
}

interface FakeScreenInstance extends ScreenHandle {
  target: Target;
  refreshes: Array<Grid | undefined>;
  interactCount: number;
  stopped: boolean;
  triggerReady: () => void;
  triggerFailed: (err: Error) => void;
}

class FakeRex implements Rex {
  hostId = 'host-1';
  clientId: string;
  hooks: Hooks;
  closed = false;

  items: Item[];
  sizes = new Map<string, Size>();
  calls: string[] = [];

  listHandler?: () => Promise<Item[]>;
  attachHandler?: (t: Target) => Promise<void>;
  sizeHandler?: (t: Target) => Promise<Size>;
  dataHandler?: (t: Target, onDirty: () => void, onLoss: (error: Error) => void) => Promise<Stream>;
  resizeHandler?: (t: Target, g: Grid) => Promise<void>;
  takeHandler?: (t: Target) => Promise<void>;
  releaseHandler?: (t: Target) => Promise<void>;
  writeHandler?: (t: Target, data: string) => Promise<void>;
  pasteHandler?: (t: Target, text: string) => Promise<void>;
  wheelHandler?: (t: Target, deltaY: -1 | 1, x: number, y: number) => Promise<void>;

  streams: Array<{
    target: Target;
    closed: boolean;
    onDirty: () => void;
    onLoss: (err: Error) => void;
  }> = [];

  constructor(hooks: Hooks, items: Item[], clientId = 'web-client-1') {
    this.hooks = hooks;
    this.items = items;
    this.clientId = clientId;
    for (const item of items) {
      this.sizes.set(item.blockId, { cols: 80, rows: 24, owner: null });
    }
  }

  async list(): Promise<Item[]> {
    this.calls.push('list');
    if (this.listHandler) return this.listHandler();
    return this.items.slice();
  }

  async attach(t: Target): Promise<void> {
    this.calls.push(`attach:${t.blockId}`);
    if (this.attachHandler) return this.attachHandler(t);
  }

  async size(t: Target): Promise<Size> {
    this.calls.push(`size:${t.blockId}`);
    if (this.sizeHandler) return this.sizeHandler(t);
    return { ...(this.sizes.get(t.blockId) ?? { cols: 80, rows: 24, owner: null }) };
  }

  async data(t: Target, onDirty: () => void, onLoss: (error: Error) => void): Promise<Stream> {
    this.calls.push(`data:${t.blockId}`);
    if (this.dataHandler) return this.dataHandler(t, onDirty, onLoss);
    const entry = { target: t, closed: false, onDirty, onLoss };
    this.streams.push(entry);
    return {
      close: () => {
        entry.closed = true;
        this.calls.push(`stream.close:${t.blockId}`);
      },
    };
  }

  async resize(t: Target, g: Grid): Promise<void> {
    this.calls.push(`resize:${t.blockId}:${g.cols}x${g.rows}`);
    if (this.resizeHandler) return this.resizeHandler(t, g);
    const cur = this.sizes.get(t.blockId) ?? { cols: 80, rows: 24, owner: null };
    this.sizes.set(t.blockId, { ...cur, cols: g.cols, rows: g.rows });
  }

  async take(t: Target): Promise<void> {
    this.calls.push(`take:${t.blockId}`);
    if (this.takeHandler) return this.takeHandler(t);
    const cur = this.sizes.get(t.blockId) ?? { cols: 80, rows: 24, owner: null };
    this.sizes.set(t.blockId, { ...cur, owner: this.clientId });
  }

  async release(t: Target): Promise<void> {
    this.calls.push(`release:${t.blockId}`);
    if (this.releaseHandler) return this.releaseHandler(t);
    const cur = this.sizes.get(t.blockId);
    if (cur && cur.owner === this.clientId) {
      this.sizes.set(t.blockId, { ...cur, owner: null });
    }
  }

  async write(t: Target, data: string): Promise<void> {
    this.calls.push(`write:${t.blockId}:${data}`);
    if (this.writeHandler) return this.writeHandler(t, data);
  }

  async paste(t: Target, text: string): Promise<void> {
    this.calls.push(`paste:${t.blockId}:${text}`);
    if (this.pasteHandler) return this.pasteHandler(t, text);
  }

  async wheel(t: Target, deltaY: -1 | 1, x: number, y: number): Promise<void> {
    this.calls.push(`wheel:${t.blockId}:${deltaY}:${x},${y}`);
    if (this.wheelHandler) return this.wheelHandler(t, deltaY, x, y);
  }

  async format(): Promise<{ content: string }> {
    return { content: '' };
  }

  async blob(): Promise<{ content: string; eof?: boolean }> {
    return { content: '', eof: true };
  }

  close(): void {
    this.closed = true;
    this.calls.push('close');
  }
}

const ITEM_A: Item = {
  hostId: 'host-1',
  sessionId: 'sess-1',
  windowId: 'win-1',
  blockId: 'block-A',
  sessionLabel: 'dev',
  windowLabel: 'main',
  blockLabel: 'Shell',
  title: 'vim notes.md',
};

const ITEM_B: Item = {
  hostId: 'host-1',
  sessionId: 'sess-1',
  windowId: 'win-2',
  blockId: 'block-B',
  sessionLabel: 'dev',
  windowLabel: 'logs',
  blockLabel: 'Shell',
  title: 'tail -f app.log',
};

const noopRender: Render = async (_frame: Frame) => {};

function createHarness(initialItems: Item[] = [ITEM_A, ITEM_B]) {
  const clock = new FakeClock();
  const states: State[] = [];
  const connections: FakeRex[] = [];
  const screens: FakeScreenInstance[] = [];
  let connectImpl: (hooks: Hooks) => Promise<Rex> = async (hooks) => {
    const rex = new FakeRex(hooks, initialItems.slice(), `web-${connections.length + 1}`);
    connections.push(rex);
    return rex;
  };

  const session = new Session(
    (s) => {
      states.push(s);
    },
    {
      connect: (hooks) => connectImpl(hooks),
      createScreen: (_rex, target, _render, ready, failed) => {
        const inst: FakeScreenInstance = {
          target,
          refreshes: [],
          interactCount: 0,
          stopped: false,
          refresh(grid?: Grid) {
            this.refreshes.push(grid);
          },
          interact() {
            this.interactCount++;
            (_rex as FakeRex).calls.push(`screen.interact:${target.blockId}`);
          },
          stop() {
            this.stopped = true;
          },
          triggerReady: ready,
          triggerFailed: failed,
        };
        screens.push(inst);
        return inst;
      },
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      layoutDebounceMs: 100,
      backoffBaseMs: 200,
      backoffMaxMs: 1000,
      releaseTimeoutMs: 300,
    },
  );

  return {
    clock,
    states,
    connections,
    screens,
    session,
    latest: () => states[states.length - 1]!,
    setConnect: (fn: (hooks: Hooks) => Promise<Rex>) => {
      connectImpl = fn;
    },
  };
}

describe('Session', () => {
  it('connects, attaches with data stream before first screen refresh, gates input until ready, and keeps state stable on dirty refreshes', async () => {
    const h = createHarness();
    h.session.start();
    assert.equal(h.latest().phase, 'connecting');

    await flushMicrotasks();
    assert.equal(h.latest().phase, 'online');
    assert.equal(h.latest().items.length, 2);

    const rex = h.connections[0]!;
    h.session.select(ITEM_A);
    const epoch = h.latest().epoch;
    assert.equal(h.latest().ready, false);

    // Mount before attach completes
    const unmount = h.session.mount(epoch, noopRender);
    await flushMicrotasks();

    // attach -> size -> data must happen before Screen is created
    assert.deepEqual(rex.calls.slice(0, 4), ['list', 'attach:block-A', 'size:block-A', 'data:block-A']);
    assert.equal(h.screens.length, 1);
    assert.deepEqual(h.screens[0]!.refreshes, [{ cols: 80, rows: 24 }]);

    // Input before screen ready is ignored
    h.session.input(epoch, 'ignored');
    await flushMicrotasks();
    assert.equal(rex.calls.some((c) => c.startsWith('write:')), false);

    // Screen signals ready -> input enabled
    h.screens[0]!.triggerReady();
    assert.equal(h.latest().ready, true);

    // Dirty refreshes keep state stable (no extra state emissions)
    const stateCountBefore = h.states.length;
    rex.streams[0]!.onDirty();
    rex.streams[0]!.onDirty();
    h.screens[0]!.triggerReady();
    assert.equal(h.states.length, stateCountBefore);
    assert.equal(h.screens[0]!.refreshes.length, 3);
    assert.equal(h.screens[0]!.refreshes[1], undefined);

    // Returning to picker triggers list() for fresh titles
    rex.items = [{ ...ITEM_A, title: 'updated title' }, ITEM_B];
    h.session.select(null);
    await flushMicrotasks();
    assert.equal(h.latest().selected, null);
    assert.equal(h.latest().items[0]!.title, 'updated title');
    unmount();
  });

  it('ignores stale responses, streams, renders, layout, fit, and queued writes across A -> B -> A', async () => {
    const h = createHarness();
    h.session.start();
    await flushMicrotasks();
    const rex = h.connections[0]!;

    const dataA1 = deferred<Stream>();
    const writeA1 = deferred<void>();
    let dataCall = 0;
    rex.dataHandler = async (t, onDirty, onLoss) => {
      dataCall++;
      if (dataCall === 1) return dataA1.promise;
      const entry = { target: t, closed: false, onDirty, onLoss };
      rex.streams.push(entry);
      return {
        close: () => {
          entry.closed = true;
        },
      };
    };
    rex.writeHandler = async (t, data) => {
      if (t.blockId === 'block-B' && data === 'first-B') return writeA1.promise;
    };

    // Select A (epoch 1)
    h.session.select(ITEM_A);
    const epochA1 = h.latest().epoch;
    h.session.mount(epochA1, noopRender);
    await flushMicrotasks();

    // Switch to B (epoch 2) while A1's data() is still pending
    h.session.select(ITEM_B);
    const epochB = h.latest().epoch;
    assert.notEqual(epochB, epochA1);
    h.session.mount(epochB, noopRender);
    await flushMicrotasks();

    // Resolve stale A1 data stream -> must be closed immediately, not attached
    let lateStreamClosed = false;
    dataA1.resolve({
      close: () => {
        lateStreamClosed = true;
      },
    });
    await flushMicrotasks();
    assert.equal(lateStreamClosed, true);

    // Make B ready, send two queued writes (first blocks, second stays queued)
    h.screens[0]!.triggerReady();
    assert.equal(h.latest().ready, true);
    h.session.input(epochB, 'first-B');
    h.session.input(epochB, 'queued-B-should-drop');

    // Switch back to A (epoch 3) before first-B resolves -> A -> B -> A
    h.session.select(ITEM_A);
    const epochA2 = h.latest().epoch;
    assert.notEqual(epochA2, epochA1);
    assert.notEqual(epochA2, epochB);
    h.session.mount(epochA2, noopRender);
    await flushMicrotasks();

    // Complete first-B write -> second queued write must NOT be sent
    writeA1.resolve();
    await flushMicrotasks();
    assert.equal(rex.calls.includes('write:block-B:queued-B-should-drop'), false);

    // Stale callbacks from epochA1 and epochB are ignored
    h.session.input(epochA1, 'stale-A1');
    h.session.input(epochB, 'stale-B');
    h.session.layout(epochA1, { cols: 40, rows: 20 });
    h.session.fit(epochB);
    h.screens[0]!.triggerReady(); // B's screen

    assert.equal(h.latest().ready, false);
    h.screens[1]!.triggerReady(); // A2's screen
    assert.equal(h.latest().ready, true);

    h.session.input(epochA2, 'live-A2');
    await flushMicrotasks();
    assert.equal(rex.calls.includes('write:block-A:live-A2'), true);
    assert.equal(rex.calls.includes('write:block-A:stale-A1'), false);
  });

  it('debounces smooth sizing, suppresses unusable grids, avoids redundant resize/take, and serializes release before claim', async () => {
    const h = createHarness();
    h.session.start();
    await flushMicrotasks();
    const rex = h.connections[0]!;

    h.session.select(ITEM_A);
    const epochA = h.latest().epoch;
    h.session.mount(epochA, noopRender);
    await flushMicrotasks();
    h.screens[0]!.triggerReady();

    // Transient unusable grids ignored
    h.session.layout(epochA, { cols: 0, rows: 0 });
    h.session.layout(epochA, { cols: 10, rows: 2 });
    h.clock.advance(200);
    await flushMicrotasks();
    assert.equal(rex.calls.some((c) => c.startsWith('resize:')), false);

    // Keyboard/rotation burst settles to ONE resize -> take
    h.session.layout(epochA, { cols: 56, rows: 50 });
    h.clock.advance(50);
    h.session.layout(epochA, { cols: 56, rows: 35 });
    h.clock.advance(50);
    h.session.layout(epochA, { cols: 56, rows: 28 });
    h.clock.advance(100);
    await flushMicrotasks();

    const resizeTakeA = rex.calls.filter((c) => c.startsWith('resize:block-A') || c.startsWith('take:block-A'));
    assert.deepEqual(resizeTakeA, ['resize:block-A:56x28', 'take:block-A']);
    assert.equal(h.latest().fitting, true);

    // Calling fit() or layout() with same grid does NOT send redundant resize or take
    const callCountBefore = rex.calls.length;
    h.session.layout(epochA, { cols: 56, rows: 28 });
    h.session.fit(epochA);
    h.clock.advance(200);
    await flushMicrotasks();
    assert.equal(rex.calls.length, callCountBefore);

    // Settled resize while already fitting sends resize ONLY (no redundant take)
    h.session.layout(epochA, { cols: 56, rows: 50 });
    h.clock.advance(100);
    await flushMicrotasks();
    assert.equal(rex.calls.filter((c) => c === 'take:block-A').length, 1);
    assert.equal(rex.calls.includes('resize:block-A:56x50'), true);

    // Serialize release(A) strictly before resize(B) + take(B)
    const releaseA = deferred<void>();
    rex.releaseHandler = async () => releaseA.promise;

    h.session.select(ITEM_B);
    const epochB = h.latest().epoch;
    h.session.mount(epochB, noopRender);
    await flushMicrotasks();
    h.session.layout(epochB, { cols: 60, rows: 30 });
    h.clock.advance(100);
    await flushMicrotasks();

    // B's resize/take must wait until release(A) resolves
    assert.equal(rex.calls.includes('release:block-A'), true);
    assert.equal(rex.calls.some((c) => c.startsWith('resize:block-B')), false);

    releaseA.resolve();
    await flushMicrotasks();
    const order = rex.calls.filter(
      (c) => c === 'release:block-A' || c === 'resize:block-B:60x30' || c === 'take:block-B',
    );
    assert.deepEqual(order, ['release:block-A', 'resize:block-B:60x30', 'take:block-B']);
    assert.equal(h.latest().fitting, true);
  });

  it('yields on desktop reclaim (including same-size reclaim without flicker), never auto-fights, and skips stale owner checks across claims', async () => {
    const h = createHarness();
    h.session.start();
    await flushMicrotasks();
    const rex = h.connections[0]!;

    h.session.select(ITEM_A);
    const epoch = h.latest().epoch;
    h.session.mount(epoch, noopRender);
    await flushMicrotasks();
    h.screens[0]!.triggerReady();

    h.session.layout(epoch, { cols: 56, rows: 28 });
    h.clock.advance(100);
    await flushMicrotasks();
    assert.equal(h.latest().fitting, true);

    // Re-ready after resize refresh
    h.screens[0]!.triggerReady();
    assert.equal(h.latest().ready, true);

    // Queue a pending layout resize, then desktop reclaims at the SAME size
    h.session.layout(epoch, { cols: 56, rows: 32 });
    rex.sizes.set('block-A', { cols: 56, rows: 28, owner: 'desktop-client' });
    rex.hooks.size('block-A');
    await flushMicrotasks();

    assert.equal(h.latest().fitting, false);
    // Same-size reclaim must not invalidate readiness
    assert.equal(h.latest().ready, true);

    // Advancing clock must NOT fire the cancelled layout resize or auto-fight
    const callsAfterReclaim = rex.calls.length;
    h.clock.advance(500);
    h.session.layout(epoch, { cols: 56, rows: 40 });
    h.clock.advance(500);
    await flushMicrotasks();
    assert.equal(rex.calls.length, callsAfterReclaim);

    // Stale size() check returning old owner across a new fit() claim must NOT falsely yield
    const staleSize = deferred<Size>();
    let interceptSize = true;
    rex.sizeHandler = async (t) => {
      if (interceptSize) {
        interceptSize = false;
        return staleSize.promise;
      }
      return { ...(rex.sizes.get(t.blockId) ?? { cols: 56, rows: 40, owner: rex.clientId }) };
    };

    // Start a size query while desktop owns it
    rex.hooks.size('block-A');
    await flushMicrotasks();

    // User taps Fit -> claims ownership
    h.session.fit(epoch);
    await flushMicrotasks();
    assert.equal(h.latest().fitting, true);

    // Now the older size() resolves with old desktop owner -> must be skipped!
    staleSize.resolve({ cols: 56, rows: 40, owner: 'desktop-client' });
    await flushMicrotasks();
    assert.equal(h.latest().fitting, true);
  });

  it('closes connection if release is uncertain on switch/deselect', async () => {
    const h = createHarness();
    h.session.start();
    await flushMicrotasks();
    const rex = h.connections[0]!;

    h.session.select(ITEM_A);
    const epoch = h.latest().epoch;
    h.session.mount(epoch, noopRender);
    await flushMicrotasks();
    h.session.layout(epoch, { cols: 56, rows: 28 });
    h.clock.advance(100);
    await flushMicrotasks();
    assert.equal(h.latest().fitting, true);

    rex.releaseHandler = async () => {
      throw new Error('release timed out');
    };

    h.session.select(null);
    await flushMicrotasks();
    assert.equal(rex.closed, true);
    assert.equal(h.latest().phase, 'offline');
  });

  it('handles hide/show with best-effort release and same-size passive resume without claiming ownership', async () => {
    const h = createHarness();
    h.session.start();
    await flushMicrotasks();
    const rex1 = h.connections[0]!;

    h.session.select(ITEM_A);
    const epoch1 = h.latest().epoch;
    h.session.mount(epoch1, noopRender);
    await flushMicrotasks();
    h.screens[0]!.triggerReady();

    h.session.layout(epoch1, { cols: 56, rows: 28 });
    h.clock.advance(100);
    await flushMicrotasks();
    assert.equal(h.latest().fitting, true);

    // Background browser -> hide()
    h.session.hide();
    await flushMicrotasks();
    assert.equal(h.latest().phase, 'offline');
    assert.equal(h.latest().ready, false);
    assert.equal(h.latest().fitting, false);
    assert.equal(rex1.calls.includes('release:block-A'), true);
    assert.equal(rex1.closed, true);
    assert.equal(rex1.streams[0]!.closed, true);

    // Next connection keeps the EXACT same server size (56x28)
    h.setConnect(async (hooks) => {
      const rex2 = new FakeRex(hooks, [ITEM_A, ITEM_B], 'web-2');
      rex2.sizes.set('block-A', { cols: 56, rows: 28, owner: null });
      h.connections.push(rex2);
      return rex2;
    });

    // Foreground browser -> show()
    h.session.show();
    await flushMicrotasks();
    const rex2 = h.connections[1]!;
    const epoch2 = h.latest().epoch;
    assert.notEqual(epoch2, epoch1);
    assert.equal(h.latest().phase, 'online');
    assert.equal(h.latest().selected?.blockId, 'block-A');

    // Mount and report same viewport layout -> must refresh screen passively, NO resize/take!
    h.session.mount(epoch2, noopRender);
    h.session.layout(epoch2, { cols: 56, rows: 28 });
    h.clock.advance(300);
    await flushMicrotasks();

    assert.equal(h.screens.length, 2);
    assert.deepEqual(h.screens[1]!.refreshes, [{ cols: 56, rows: 28 }]);
    assert.equal(rex2.calls.some((c) => c.startsWith('resize:') || c.startsWith('take:')), false);
    assert.equal(h.latest().fitting, false);

    h.screens[1]!.triggerReady();
    assert.equal(h.latest().ready, true);
  });

  it('never substitutes another target if selected terminal disappears on reconnect', async () => {
    const h = createHarness();
    h.session.start();
    await flushMicrotasks();
    const rex1 = h.connections[0]!;

    h.session.select(ITEM_A);
    await flushMicrotasks();

    // Next connection only has ITEM_B
    h.setConnect(async (hooks) => {
      const rex2 = new FakeRex(hooks, [ITEM_B], 'web-2');
      h.connections.push(rex2);
      return rex2;
    });

    rex1.hooks.lost(new Error('network drop'));
    assert.equal(h.latest().phase, 'offline');

    h.clock.advance(200);
    await flushMicrotasks();
    assert.equal(h.latest().phase, 'online');
    assert.equal(h.latest().selected, null);
    assert.equal(h.latest().items.length, 1);
    assert.equal(h.latest().items[0]!.blockId, 'block-B');
  });

  it('serializes writes and pastes, marks uncertain without replay on failure, and clears on dismissWarning', async () => {
    const h = createHarness();
    h.session.start();
    await flushMicrotasks();
    const rex = h.connections[0]!;

    h.session.select(ITEM_A);
    const epoch = h.latest().epoch;
    h.session.mount(epoch, noopRender);
    await flushMicrotasks();
    h.screens[0]!.triggerReady();

    const w1 = deferred<void>();
    const w2 = deferred<void>();
    let writeIdx = 0;
    rex.writeHandler = async () => {
      writeIdx++;
      if (writeIdx === 1) return w1.promise;
      return w2.promise;
    };

    h.session.input(epoch, 'a');
    h.session.paste(epoch, 'hello');
    h.session.input(epoch, 'b');

    // Only the first write is in flight
    assert.deepEqual(
      rex.calls.filter((c) => c.startsWith('write:') || c.startsWith('paste:')),
      ['write:block-A:a'],
    );

    w1.resolve();
    await flushMicrotasks();
    // Paste ran second, then second write started
    assert.deepEqual(
      rex.calls.filter((c) => c.startsWith('write:') || c.startsWith('paste:')),
      ['write:block-A:a', 'paste:block-A:hello', 'write:block-A:b'],
    );

    // Queue another write while 'b' is in flight, then fail 'b' ambiguously
    h.session.input(epoch, 'c-must-not-run');
    w2.reject(new Error('timeout'));
    await flushMicrotasks();

    assert.equal(h.latest().uncertain, true);
    // Neither 'b' replayed nor 'c-must-not-run' sent
    assert.deepEqual(
      rex.calls.filter((c) => c.startsWith('write:') || c.startsWith('paste:')),
      ['write:block-A:a', 'paste:block-A:hello', 'write:block-A:b'],
    );

    h.session.dismissWarning();
    assert.equal(h.latest().uncertain, false);
  });

  it('uses bounded backoff for transient errors, stops on fatal errors, and recovers from data stream loss', async () => {
    const h = createHarness();
    let attempts = 0;
    h.setConnect(async (hooks) => {
      attempts++;
      if (attempts <= 3) {
        throw new RexError(`transient-${attempts}`, false);
      }
      const rex = new FakeRex(hooks, [ITEM_A], `web-${attempts}`);
      h.connections.push(rex);
      return rex;
    });

    h.session.start();
    await flushMicrotasks();
    assert.equal(h.latest().phase, 'offline');
    assert.equal(attempts, 1);

    // Backoff: 200ms, 400ms, 800ms
    h.clock.advance(199);
    await flushMicrotasks();
    assert.equal(attempts, 1);

    h.clock.advance(1);
    await flushMicrotasks();
    assert.equal(attempts, 2);

    h.clock.advance(400);
    await flushMicrotasks();
    assert.equal(attempts, 3);

    h.clock.advance(800);
    await flushMicrotasks();
    assert.equal(attempts, 4);
    assert.equal(h.latest().phase, 'online');

    // Data stream loss disables input and recovers passively
    const rex = h.connections[0]!;
    h.session.select(ITEM_A);
    const epoch = h.latest().epoch;
    h.session.mount(epoch, noopRender);
    await flushMicrotasks();
    h.screens[0]!.triggerReady();
    assert.equal(h.latest().ready, true);

    rex.streams[0]!.onLoss(new Error('data socket dropped'));
    assert.equal(h.latest().ready, false);
    assert.equal(h.latest().message, 'data socket dropped');
    assert.equal(h.screens[0]!.stopped, true);

    h.clock.advance(200);
    await flushMicrotasks();
    assert.equal(h.screens.length, 2);
    h.screens[1]!.triggerReady();
    assert.equal(h.latest().ready, true);
    assert.equal(h.latest().message, '');

    // Fatal error stops auto-reconnect until manual retry()
    h.setConnect(async () => {
      throw new RexError('unauthorized', true);
    });
    rex.hooks.lost(new RexError('auth revoked', true));
    assert.equal(h.latest().phase, 'error');
    assert.equal(h.clock.pendingCount(), 0);

    // Manual disconnect does not auto-reconnect
    h.setConnect(async (hooks) => {
      const next = new FakeRex(hooks, [ITEM_A], 'web-retry');
      h.connections.push(next);
      return next;
    });
    h.session.retry();
    await flushMicrotasks();
    assert.equal(h.latest().phase, 'online');

    h.session.disconnect();
    assert.equal(h.latest().phase, 'offline');
    assert.equal(h.clock.pendingCount(), 0);
  });

  it('isolates in-flight/queued input per epoch so stale A write does not block B or falsely warn/wipe on A -> B -> A, while loss preserves warning', async () => {
    const h = createHarness();
    h.session.start();
    await flushMicrotasks();
    const rex = h.connections[0]!;

    const staleWriteA1 = deferred<void>();
    const liveWriteA2First = deferred<void>();
    rex.writeHandler = async (t, data) => {
      if (t.blockId === 'block-A' && data === 'stuck-A1') return staleWriteA1.promise;
      if (t.blockId === 'block-A' && data === 'live-A2-1') return liveWriteA2First.promise;
    };

    // Select A (epoch 1) and start a stuck write
    h.session.select(ITEM_A);
    const epochA1 = h.latest().epoch;
    h.session.mount(epochA1, noopRender);
    await flushMicrotasks();
    h.screens[0]!.triggerReady();
    h.session.input(epochA1, 'stuck-A1');

    // Switch to B (epoch 2): B writes must NOT be blocked by stuck A1 write
    h.session.select(ITEM_B);
    const epochB = h.latest().epoch;
    h.session.mount(epochB, noopRender);
    await flushMicrotasks();
    h.screens[1]!.triggerReady();
    h.session.input(epochB, 'fast-B');
    await flushMicrotasks();
    assert.equal(rex.calls.includes('write:block-B:fast-B'), true);

    // Switch back to A (epoch 3), start live-A2-1 and queue live-A2-2
    h.session.select(ITEM_A);
    const epochA2 = h.latest().epoch;
    h.session.mount(epochA2, noopRender);
    await flushMicrotasks();
    h.screens[2]!.triggerReady();
    h.session.input(epochA2, 'live-A2-1');
    h.session.input(epochA2, 'live-A2-2');

    // Reject stale A1 write -> must NOT wipe epochA2's queue or set false uncertain warning
    staleWriteA1.reject(new Error('stale write failed'));
    await flushMicrotasks();
    assert.equal(h.latest().uncertain, false);

    // Resolve live-A2-1 -> queued live-A2-2 must still drain cleanly
    liveWriteA2First.resolve();
    await flushMicrotasks();
    assert.equal(rex.calls.includes('write:block-A:live-A2-2'), true);

    // Genuine ambiguous delivery at connection loss MUST still set uncertain: true
    const lostWrite = deferred<void>();
    rex.writeHandler = async () => lostWrite.promise;
    h.session.input(epochA2, 'in-flight-at-loss');
    rex.hooks.lost(new Error('socket dropped'));
    assert.equal(h.latest().uncertain, true);
  });

  it('keeps ready stable across normal grid resizes on a healthy connection while failing closed on loss/error', async () => {
    const h = createHarness();
    h.session.start();
    await flushMicrotasks();
    const rex = h.connections[0]!;

    h.session.select(ITEM_A);
    const epoch = h.latest().epoch;
    h.session.mount(epoch, noopRender);
    await flushMicrotasks();

    // No premature initial ready before first screen render
    assert.equal(h.latest().ready, false);
    h.screens[0]!.triggerReady();
    assert.equal(h.latest().ready, true);

    // Normal resize on healthy connection updates screen without dropping ready
    const readyBeforeResize = h.states.map((s) => s.ready);
    rex.sizes.set('block-A', { cols: 56, rows: 28, owner: rex.clientId });
    rex.hooks.size('block-A');
    await flushMicrotasks();

    assert.equal(h.latest().ready, true);
    assert.deepEqual(h.screens[0]!.refreshes[h.screens[0]!.refreshes.length - 1], { cols: 56, rows: 28 });
    assert.equal(h.states.slice(readyBeforeResize.length).some((s) => !s.ready), false);

    // Failure still fails closed
    h.screens[0]!.triggerFailed(new Error('capture failed'));
    assert.equal(h.latest().ready, false);
  });

  it('does not treat another owner as reclaim before first take completes during debounce', async () => {
    const h = createHarness();
    h.session.start();
    await flushMicrotasks();
    const rex = h.connections[0]!;
    rex.sizes.set('block-A', { cols: 120, rows: 36, owner: 'desktop-client' });

    h.session.select(ITEM_A);
    const epoch = h.latest().epoch;
    h.session.mount(epoch, noopRender);
    await flushMicrotasks();
    h.screens[0]!.triggerReady();

    // Start layout debounce, then size event arrives with desktop still owning before first take
    h.session.layout(epoch, { cols: 56, rows: 28 });
    h.clock.advance(50);
    rex.hooks.size('block-A');
    await flushMicrotasks();

    // Debounce completes and still performs initial resize + take
    h.clock.advance(50);
    await flushMicrotasks();
    assert.equal(h.latest().fitting, true);
    assert.deepEqual(
      rex.calls.filter((c) => c.startsWith('resize:block-A') || c.startsWith('take:block-A')),
      ['resize:block-A:56x28', 'take:block-A'],
    );
  });

  it('follows up with latest resize instead of releasing when another layout arrives mid-take', async () => {
    const h = createHarness();
    h.session.start();
    await flushMicrotasks();
    const rex = h.connections[0]!;

    const takeDeferred = deferred<void>();
    rex.takeHandler = async (t) => {
      await takeDeferred.promise;
      const cur = rex.sizes.get(t.blockId) ?? { cols: 56, rows: 50, owner: null };
      rex.sizes.set(t.blockId, { ...cur, owner: rex.clientId });
    };

    h.session.select(ITEM_A);
    const epoch = h.latest().epoch;
    h.session.mount(epoch, noopRender);
    await flushMicrotasks();
    h.screens[0]!.triggerReady();

    // Initial layout triggers resize(56x50) -> take (held in flight)
    h.session.layout(epoch, { cols: 56, rows: 50 });
    h.clock.advance(100);
    await flushMicrotasks();

    // New layout arrives mid-take (e.g. software keyboard opens)
    h.session.layout(epoch, { cols: 56, rows: 28 });
    h.clock.advance(150);
    await flushMicrotasks();

    // Complete take -> must NOT release; must stay fitting and follow with resize(56x28)
    takeDeferred.resolve();
    await flushMicrotasks();

    assert.equal(h.latest().fitting, true);
    assert.equal(rex.calls.includes('release:block-A'), false);
    assert.deepEqual(
      rex.calls.filter((c) => c.startsWith('resize:block-A') || c.startsWith('take:block-A')),
      ['resize:block-A:56x50', 'take:block-A', 'resize:block-A:56x28'],
    );
  });

  it('bounds retries on repeated capture failures and stops with ready false and visible error', async () => {
    const h = createHarness();
    h.session.start();
    await flushMicrotasks();

    h.session.select(ITEM_A);
    const epoch = h.latest().epoch;
    h.session.mount(epoch, noopRender);
    await flushMicrotasks();

    // Default maxAttachRetries is 5: initial attempt + 5 retries = 6 screen creations total
    for (let i = 0; i < 6; i++) {
      assert.equal(h.screens.length, i + 1);
      h.screens[i]!.triggerFailed(new Error(`capture-err-${i + 1}`));
      assert.equal(h.latest().ready, false);
      assert.equal(h.latest().message, `capture-err-${i + 1}`);
      if (i < 5) {
        assert.equal(h.clock.pendingCount(), 1);
        h.clock.advance(2_000);
        await flushMicrotasks();
      }
    }

    // After exhausting maxAttachRetries, no further retry timer is armed
    assert.equal(h.clock.pendingCount(), 0);
    h.clock.advance(10_000);
    await flushMicrotasks();
    assert.equal(h.screens.length, 6);
    assert.equal(h.latest().ready, false);
    assert.equal(h.latest().message, 'capture-err-6');
  });

  it('notifies screen.interact() strictly before outbound write/paste and ignores stale input', async () => {
    const h = createHarness();
    h.session.start();
    await flushMicrotasks();
    const rex = h.connections[0]!;

    h.session.select(ITEM_A);
    const epoch = h.latest().epoch;
    h.session.mount(epoch, noopRender);
    await flushMicrotasks();

    // Not ready yet: input dropped and interact NOT called
    h.session.input(epoch, 'x');
    assert.equal(h.screens[0]!.interactCount, 0);

    h.screens[0]!.triggerReady();
    // Stale epoch and empty string dropped without interact
    h.session.input(epoch - 1, 'stale');
    h.session.input(epoch, '');
    assert.equal(h.screens[0]!.interactCount, 0);

    // Outbound write and paste notify interact strictly before RPC
    const w1 = deferred<void>();
    rex.writeHandler = async () => w1.promise;
    h.session.input(epoch, 'a');
    h.session.paste(epoch, 'hello');
    w1.resolve();
    await flushMicrotasks();

    const ioCalls = rex.calls.filter(
      (c) => c.startsWith('screen.interact:') || c.startsWith('write:') || c.startsWith('paste:'),
    );
    assert.deepEqual(ioCalls, [
      'screen.interact:block-A',
      'write:block-A:a',
      'screen.interact:block-A',
      'paste:block-A:hello',
    ]);
  });

  it('coalesces adjacent pending ordinary text writes while awaiting ack without combining control/escape/wheel/paste or exceeding byte bound', async () => {
    const h = createHarness();
    h.session.start();
    await flushMicrotasks();
    const rex = h.connections[0]!;

    h.session.select(ITEM_A);
    const epoch = h.latest().epoch;
    h.session.mount(epoch, noopRender);
    await flushMicrotasks();
    h.screens[0]!.triggerReady();

    // First write dispatches immediately (no wait) and stays in flight
    const first = deferred<void>();
    let firstHeld = true;
    rex.writeHandler = async () => {
      if (firstHeld) {
        firstHeld = false;
        return first.promise;
      }
    };

    h.session.input(epoch, 'a');
    assert.deepEqual(
      rex.calls.filter((c) => c.startsWith('write:') || c.startsWith('paste:')),
      ['write:block-A:a'],
    );

    // Queue adjacent printable text, control keys, escape/wheel, paste, and more text
    h.session.input(epoch, 'b');
    h.session.input(epoch, 'c');
    h.session.input(epoch, ' ');
    h.session.input(epoch, 'é');
    h.session.input(epoch, '\r');
    h.session.input(epoch, 'd');
    h.session.input(epoch, 'e');
    h.session.input(epoch, '\x1b[A'); // arrow up
    h.session.input(epoch, '\x1b[<64;10;5M'); // wheel
    h.session.input(epoch, '\x7f'); // backspace
    h.session.input(epoch, '\x03'); // Ctrl+C
    h.session.input(epoch, 'f');
    h.session.paste(epoch, 'gh');
    h.session.input(epoch, 'i');
    h.session.input(epoch, 'j');

    first.resolve();
    await flushMicrotasks(40);

    assert.deepEqual(
      rex.calls.filter((c) => c.startsWith('write:') || c.startsWith('paste:')),
      [
        'write:block-A:a',
        'write:block-A:bc é',
        'write:block-A:\r',
        'write:block-A:de',
        'write:block-A:\x1b[A',
        'write:block-A:\x1b[<64;10;5M',
        'write:block-A:\x7f',
        'write:block-A:\x03',
        'write:block-A:f',
        'paste:block-A:gh',
        'write:block-A:ij',
      ],
    );

    // Byte bound: coalescing splits when exceeding 4096 UTF-8 bytes
    const gate = deferred<void>();
    let holdGate = true;
    const sentLengths: number[] = [];
    rex.writeHandler = async (_t, data) => {
      sentLengths.push(Buffer.byteLength(data, 'utf8'));
      if (holdGate) {
        holdGate = false;
        return gate.promise;
      }
    };

    const chunk2500 = 'x'.repeat(2500);
    h.session.input(epoch, '0'); // in-flight gate (1 byte)
    h.session.input(epoch, chunk2500); // queued #1 (2500 bytes)
    h.session.input(epoch, chunk2500); // would be 5000 > 4096 -> queued #2 (2500 bytes)
    h.session.input(epoch, '!'); // 2500 + 1 <= 4096 -> merged into queued #2 (2501 bytes)
    gate.resolve();
    await flushMicrotasks(20);

    assert.deepEqual(sentLengths, [1, 2500, 2501]);

    // Ambiguous failure on a coalesced write warns without replay and drops remaining queued writes
    const failGate = deferred<void>();
    const coalescedFail = deferred<void>();
    let step = 0;
    const failedWrites: string[] = [];
    rex.writeHandler = async (_t, data) => {
      failedWrites.push(data);
      step++;
      if (step === 1) return failGate.promise;
      if (step === 2) return coalescedFail.promise;
    };

    h.session.input(epoch, '1');
    h.session.input(epoch, '2');
    h.session.input(epoch, '3');
    h.session.input(epoch, '\r');
    failGate.resolve();
    await flushMicrotasks();

    // '23' is now in flight; reject it -> uncertain: true, '\r' dropped, '23' not replayed
    coalescedFail.reject(new Error('write timeout'));
    await flushMicrotasks();

    assert.equal(h.latest().uncertain, true);
    assert.deepEqual(failedWrites, ['1', '23']);
  });

  it('queues native wheel events in order with input, caps queued wheels, never merges with text, and gates on epoch/ready', async () => {
    const h = createHarness();
    h.session.start();
    await flushMicrotasks();
    const rex = h.connections[0]!;

    h.session.select(ITEM_A);
    const epoch = h.latest().epoch;
    h.session.mount(epoch, noopRender);
    await flushMicrotasks();

    // Not ready -> wheel ignored
    h.session.wheel(epoch, -1, 10, 5);
    assert.equal(rex.calls.some((c) => c.startsWith('wheel:')), false);

    h.screens[0]!.triggerReady();

    // Stale epoch -> wheel ignored
    h.session.wheel(epoch - 1, 1, 10, 5);
    assert.equal(rex.calls.some((c) => c.startsWith('wheel:')), false);

    // Hold first write in flight, queue text + 6 wheel events + trailing text
    const gate = deferred<void>();
    let holdFirst = true;
    rex.writeHandler = async () => {
      if (holdFirst) {
        holdFirst = false;
        return gate.promise;
      }
    };

    h.session.input(epoch, 'a');
    h.session.input(epoch, 'b');
    h.session.wheel(epoch, -1, 10, 5);
    h.session.wheel(epoch, -1, 10, 6);
    h.session.wheel(epoch, 1, 10, 7);
    h.session.wheel(epoch, 1, 10, 8);
    // 5th and 6th queued wheel events exceed cap (4) and must be discarded
    h.session.wheel(epoch, 1, 10, 9);
    h.session.wheel(epoch, 1, 10, 10);
    // Trailing text after wheel must NOT merge with 'b' before wheel
    h.session.input(epoch, 'c');
    h.session.input(epoch, 'd');

    // Only 'a' is in flight before gate resolves (strictly one outstanding)
    assert.deepEqual(
      rex.calls.filter((c) => c.startsWith('write:') || c.startsWith('wheel:')),
      ['write:block-A:a'],
    );

    gate.resolve();
    await flushMicrotasks(40);

    assert.deepEqual(
      rex.calls.filter((c) => c.startsWith('write:') || c.startsWith('wheel:')),
      [
        'write:block-A:a',
        'write:block-A:b',
        'wheel:block-A:-1:10,5',
        'wheel:block-A:-1:10,6',
        'wheel:block-A:1:10,7',
        'wheel:block-A:1:10,8',
        'write:block-A:cd',
      ],
    );
  });

  it('pipelines up to 8 contiguous wheel RPCs before acks with a bounded 4-event backlog', async () => {
    const h = createHarness();
    h.session.start();
    await flushMicrotasks();
    const rex = h.connections[0]!;

    h.session.select(ITEM_A);
    const epoch = h.latest().epoch;
    h.session.mount(epoch, noopRender);
    await flushMicrotasks();
    h.screens[0]!.triggerReady();

    const pendingWheels: Deferred<void>[] = [];
    const sentWheels: number[] = [];
    rex.wheelHandler = async (_t, _dy, _x, y) => {
      sentWheels.push(y);
      const d = deferred<void>();
      pendingWheels.push(d);
      return d.promise;
    };

    // Separate touch-move wheel events arrive while all prior acks are still held
    for (let i = 1; i <= 14; i++) {
      h.session.wheel(epoch, 1, 10, i);
    }

    // Up to 8 wheel RPCs are immediately in flight; 9..12 are queued; 13..14 are discarded
    assert.deepEqual(sentWheels, [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.equal(h.screens[0]!.interactCount, 8);

    // Resolving one ack opens one slot for the next queued wheel (#9)
    pendingWheels[0]!.resolve();
    await flushMicrotasks();
    assert.deepEqual(sentWheels, [1, 2, 3, 4, 5, 6, 7, 8, 9]);

    // Resolving remaining acks (including out of order) drains 10..12 in order; 13..14 were dropped
    for (let i = 7; i >= 1; i--) {
      pendingWheels[i]!.resolve();
    }
    await flushMicrotasks();
    assert.deepEqual(sentWheels, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);

    for (let i = 8; i < pendingWheels.length; i++) {
      pendingWheels[i]!.resolve();
    }
    await flushMicrotasks();
    assert.deepEqual(sentWheels, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  });

  it('drops saturated TrackPoint wheels without queuing post-release backlog while preserving normal wheel backlog', async () => {
    const h = createHarness();
    h.session.start();
    await flushMicrotasks();
    const rex = h.connections[0]!;

    h.session.select(ITEM_A);
    const epoch = h.latest().epoch;
    h.session.mount(epoch, noopRender);
    await flushMicrotasks();
    h.screens[0]!.triggerReady();

    const pendingWheels: Deferred<void>[] = [];
    const sentWheels: number[] = [];
    rex.wheelHandler = async (_t, _dy, _x, y) => {
      sentWheels.push(y);
      const d = deferred<void>();
      pendingWheels.push(d);
      return d.promise;
    };

    // TrackPoint calls with dropIfSaturated fill 8 in-flight slots and drop excess immediately.
    for (let i = 1; i <= 14; i++) {
      h.session.wheel(epoch, 1, 10, i, { dropIfSaturated: true });
    }
    assert.deepEqual(sentWheels, [1, 2, 3, 4, 5, 6, 7, 8]);

    // Resolving all 8 in-flight RPCs dispatches zero trailing queued joystick wheels.
    for (const d of pendingWheels) d.resolve();
    await flushMicrotasks();
    assert.deepEqual(sentWheels, [1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it('enforces strict order barriers between pipelined wheels and serialized writes/pastes', async () => {
    const h = createHarness();
    h.session.start();
    await flushMicrotasks();
    const rex = h.connections[0]!;

    h.session.select(ITEM_A);
    const epoch = h.latest().epoch;
    h.session.mount(epoch, noopRender);
    await flushMicrotasks();
    h.screens[0]!.triggerReady();

    const wheelGates: Deferred<void>[] = [];
    const writeGate = deferred<void>();
    const pasteGate = deferred<void>();
    rex.wheelHandler = async () => {
      const d = deferred<void>();
      wheelGates.push(d);
      return d.promise;
    };
    rex.writeHandler = async () => writeGate.promise;
    rex.pasteHandler = async () => pasteGate.promise;

    // 3 contiguous wheels pipeline immediately, followed by write, paste, and a trailing wheel
    h.session.wheel(epoch, -1, 1, 1);
    h.session.wheel(epoch, -1, 1, 2);
    h.session.wheel(epoch, -1, 1, 3);
    h.session.input(epoch, 'x');
    h.session.paste(epoch, 'y');
    h.session.wheel(epoch, 1, 1, 4);

    const ioCalls = () =>
      rex.calls.filter((c) => c.startsWith('wheel:') || c.startsWith('write:') || c.startsWith('paste:'));

    // Trailing write, paste, and post-barrier wheel must wait for all 3 in-flight wheels to ack
    assert.deepEqual(ioCalls(), [
      'wheel:block-A:-1:1,1',
      'wheel:block-A:-1:1,2',
      'wheel:block-A:-1:1,3',
    ]);

    // Partial wheel acks (out of order) must still hold the write barrier
    wheelGates[0]!.resolve();
    wheelGates[2]!.resolve();
    await flushMicrotasks();
    assert.deepEqual(ioCalls(), [
      'wheel:block-A:-1:1,1',
      'wheel:block-A:-1:1,2',
      'wheel:block-A:-1:1,3',
    ]);

    // Final wheel ack releases only the serialized write (paste and trailing wheel still wait)
    wheelGates[1]!.resolve();
    await flushMicrotasks();
    assert.deepEqual(ioCalls(), [
      'wheel:block-A:-1:1,1',
      'wheel:block-A:-1:1,2',
      'wheel:block-A:-1:1,3',
      'write:block-A:x',
    ]);

    // Write ack releases only the serialized paste (trailing wheel still waits)
    writeGate.resolve();
    await flushMicrotasks();
    assert.deepEqual(ioCalls(), [
      'wheel:block-A:-1:1,1',
      'wheel:block-A:-1:1,2',
      'wheel:block-A:-1:1,3',
      'write:block-A:x',
      'paste:block-A:y',
    ]);

    // Paste ack releases the trailing wheel
    pasteGate.resolve();
    await flushMicrotasks();
    assert.deepEqual(ioCalls(), [
      'wheel:block-A:-1:1,1',
      'wheel:block-A:-1:1,2',
      'wheel:block-A:-1:1,3',
      'write:block-A:x',
      'paste:block-A:y',
      'wheel:block-A:1:1,4',
    ]);
  });

  it('drops unsent queued wheels and writes on wheel failure without replay, warns on failure/loss, and isolates stale epoch switches', async () => {
    const h = createHarness();
    h.session.start();
    await flushMicrotasks();
    const rex = h.connections[0]!;

    h.session.select(ITEM_A);
    const epochA1 = h.latest().epoch;
    h.session.mount(epochA1, noopRender);
    await flushMicrotasks();
    h.screens[0]!.triggerReady();

    // Fill 8 in-flight wheels + 2 queued wheels + 1 trailing write
    const failGates: Deferred<void>[] = [];
    const dispatched: number[] = [];
    rex.wheelHandler = async (_t, _dy, _x, y) => {
      dispatched.push(y);
      const d = deferred<void>();
      failGates.push(d);
      return d.promise;
    };

    for (let i = 1; i <= 10; i++) {
      h.session.wheel(epochA1, -1, 1, i);
    }
    h.session.input(epochA1, 'must-drop');
    assert.deepEqual(dispatched, [1, 2, 3, 4, 5, 6, 7, 8]);

    // Reject first wheel -> uncertain warns, no replay, queued 9..10 and trailing write are dropped
    failGates[0]!.reject(new Error('wheel failed'));
    for (let i = 1; i < failGates.length; i++) {
      failGates[i]!.resolve();
    }
    await flushMicrotasks();

    assert.equal(h.latest().uncertain, true);
    assert.deepEqual(dispatched, [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.equal(rex.calls.includes('write:block-A:must-drop'), false);

    h.session.dismissWarning();
    assert.equal(h.latest().uncertain, false);

    // Switching A -> B -> A while A has 8 held wheels + 2 queued wheels isolates epochs cleanly
    const staleA1Gates: Deferred<void>[] = [];
    rex.wheelHandler = async (t) => {
      if (t.blockId === 'block-A' && staleA1Gates.length < 8) {
        const d = deferred<void>();
        staleA1Gates.push(d);
        return d.promise;
      }
    };

    for (let i = 101; i <= 110; i++) {
      h.session.wheel(epochA1, 1, 2, i);
    }
    assert.equal(staleA1Gates.length, 8);

    // Switch to B: B wheel must not be blocked by A's held wheels
    h.session.select(ITEM_B);
    const epochB = h.latest().epoch;
    h.session.mount(epochB, noopRender);
    await flushMicrotasks();
    h.screens[1]!.triggerReady();

    h.session.wheel(epochB, 1, 5, 5);
    await flushMicrotasks();
    assert.equal(rex.calls.includes('wheel:block-B:1:5,5'), true);

    // Reject and resolve stale A1 wheels -> must not send queued 109..110 or falsely warn on B
    staleA1Gates[0]!.reject(new Error('stale wheel failed'));
    for (let i = 1; i < staleA1Gates.length; i++) {
      staleA1Gates[i]!.resolve();
    }
    await flushMicrotasks();
    assert.equal(h.latest().uncertain, false);
    assert.equal(rex.calls.includes('wheel:block-A:1:2,109'), false);
    assert.equal(rex.calls.includes('wheel:block-A:1:2,110'), false);

    // Connection loss while a wheel is in flight must still mark uncertain
    const lossWheel = deferred<void>();
    rex.wheelHandler = async () => lossWheel.promise;
    h.session.wheel(epochB, -1, 6, 6);
    rex.hooks.lost(new Error('socket dropped'));
    assert.equal(h.latest().uncertain, true);
  });

  it('checks 60 KiB JSON-encoded UTF-8 byte cap in fitsCompose across ASCII, newlines, and multibyte Unicode', () => {
    // 60 KiB = 61,440 bytes; JSON.stringify adds 2 quote bytes
    assert.equal(fitsCompose(''), true);
    assert.equal(fitsCompose('a'.repeat(61_438)), true);
    assert.equal(fitsCompose('a'.repeat(61_439)), false);

    // Each '\n' encodes to 2 JSON bytes ("\\n")
    assert.equal(fitsCompose('\n'.repeat(30_719)), true);
    assert.equal(fitsCompose('\n'.repeat(30_720)), false);

    // Each '😀' encodes to 4 UTF-8 bytes in JSON
    assert.equal(fitsCompose('😀'.repeat(15_359) + 'aa'), true);
    assert.equal(fitsCompose('😀'.repeat(15_359) + 'aaa'), false);
  });

  it('submits compose batch as paste then CR only upon paste ack, rejects invalid/stale/oversized submits, and drops CR on failure or epoch switch', async () => {
    const h = createHarness();
    h.session.start();
    await flushMicrotasks();
    const rex = h.connections[0]!;

    h.session.select(ITEM_A);
    const epochA1 = h.latest().epoch;
    h.session.mount(epochA1, noopRender);
    await flushMicrotasks();

    // Not ready -> rejected without sending anything
    assert.equal(h.session.submit(epochA1, 'too-early'), false);
    assert.equal(rex.calls.some((c) => c.startsWith('paste:') || c.startsWith('write:')), false);

    h.screens[0]!.triggerReady();

    // Stale epoch, empty text, and oversized text -> rejected without sending anything
    assert.equal(h.session.submit(epochA1 - 1, 'stale'), false);
    assert.equal(h.session.submit(epochA1, ''), false);
    assert.equal(h.session.submit(epochA1, 'a'.repeat(61_439)), false);
    assert.equal(h.session.submit(epochA1, '😀'.repeat(15_360)), false);
    assert.equal(rex.calls.some((c) => c.startsWith('paste:') || c.startsWith('write:')), false);

    // Held paste ack with Unicode and newline: CR must wait until paste resolves
    const paste1 = deferred<void>();
    rex.pasteHandler = async () => paste1.promise;

    const payload = 'héllo\nworld 🚀';
    assert.equal(h.session.submit(epochA1, payload), true);

    const ioCalls = () =>
      rex.calls.filter((c) => c.startsWith('screen.interact:') || c.startsWith('paste:') || c.startsWith('write:'));

    assert.deepEqual(ioCalls(), [
      'screen.interact:block-A',
      `paste:block-A:${payload}`,
    ]);

    // Queue trailing text while submit is in flight -> must stay ordered after CR without coalescing
    h.session.input(epochA1, 'after');

    paste1.resolve();
    await flushMicrotasks();

    assert.deepEqual(ioCalls(), [
      'screen.interact:block-A',
      `paste:block-A:${payload}`,
      'screen.interact:block-A',
      'write:block-A:\r',
      'screen.interact:block-A',
      'write:block-A:after',
    ]);

    // Paste failure drops CR without replay and sets uncertain warning
    const pasteFail = deferred<void>();
    const pasteAttempts: string[] = [];
    rex.pasteHandler = async (_t, text) => {
      pasteAttempts.push(text);
      return pasteFail.promise;
    };
    const writeCountBeforeFail = rex.calls.filter((c) => c.startsWith('write:')).length;

    assert.equal(h.session.submit(epochA1, 'will-fail'), true);
    pasteFail.reject(new Error('paste timeout'));
    await flushMicrotasks();

    assert.deepEqual(pasteAttempts, ['will-fail']);
    assert.equal(rex.calls.filter((c) => c.startsWith('write:')).length, writeCountBeforeFail);
    assert.equal(h.latest().uncertain, true);

    h.session.dismissWarning();
    assert.equal(h.latest().uncertain, false);

    // Epoch switch before paste ack drops CR for prior target and does not block new target
    const pasteSwitch = deferred<void>();
    rex.pasteHandler = async (t) => {
      if (t.blockId === 'block-A') return pasteSwitch.promise;
    };
    const writeCountBeforeSwitch = rex.calls.filter((c) => c.startsWith('write:block-A:')).length;

    assert.equal(h.session.submit(epochA1, 'before-switch'), true);
    h.session.select(ITEM_B);
    const epochB = h.latest().epoch;
    h.session.mount(epochB, noopRender);
    await flushMicrotasks();
    h.screens[1]!.triggerReady();

    pasteSwitch.resolve();
    await flushMicrotasks();
    assert.equal(rex.calls.filter((c) => c.startsWith('write:block-A:')).length, writeCountBeforeSwitch);

    // New target submits cleanly
    assert.equal(h.session.submit(epochB, 'on-B'), true);
    await flushMicrotasks();
    assert.deepEqual(
      rex.calls.filter((c) => c.startsWith('paste:block-B:') || c.startsWith('write:block-B:')),
      ['paste:block-B:on-B', 'write:block-B:\r'],
    );

    // Offline / hidden -> rejected without sending anything
    h.session.hide();
    assert.equal(h.session.submit(epochB, 'while-hidden'), false);
  });
});

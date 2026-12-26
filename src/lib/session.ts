import { connect, type Grid, type Item, type Rex, type Stream, type Target } from './rex';
import { Screen, type Render } from './screen';

export interface State {
  phase: 'connecting' | 'online' | 'offline' | 'error';
  message: string;
  items: Item[];
  selected: Target | null;
  epoch: number;
  ready: boolean;
  fitting: boolean;
  uncertain: boolean;
}

export interface ScreenHandle {
  refresh(grid?: Grid): void;
  interact?(): void;
  stop(): void;
}

export interface SessionDeps {
  connect: typeof connect;
  createScreen: (
    rex: Rex,
    target: Target,
    render: Render,
    ready: () => void,
    failed: (error: Error) => void,
  ) => ScreenHandle;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (id: unknown) => void;
  layoutDebounceMs: number;
  backoffBaseMs: number;
  backoffMaxMs: number;
  releaseTimeoutMs: number;
  maxAttachRetries: number;
}

type InputOp =
  | { kind: 'write'; text: string; epoch: number; connGen: number; target: Target }
  | { kind: 'paste'; text: string; epoch: number; connGen: number; target: Target }
  | { kind: 'wheel'; deltaY: -1 | 1; x: number; y: number; epoch: number; connGen: number; target: Target };

interface InputState {
  epoch: number;
  queue: InputOp[];
  inFlightSerial: boolean;
  inFlightWheel: number;
}

type TimerKey = 'reconnect' | 'layout' | 'attachRetry';

const MIN_COLS = 20;
const MIN_ROWS = 4;
const MAX_COLS = 500;
const MAX_ROWS = 200;
const MAX_COALESCE_BYTES = 4_096;
const MAX_COMPOSE_JSON_BYTES = 60 * 1024;
const MAX_INFLIGHT_WHEEL = 8;
const MAX_QUEUED_WHEEL = 4;

const utf8Encoder = new TextEncoder();

function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

export function fitsCompose(text: string): boolean {
  return utf8ByteLength(JSON.stringify(text)) <= MAX_COMPOSE_JSON_BYTES;
}

function isCoalescableText(text: string): boolean {
  if (!text) return false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) {
      return false;
    }
  }
  return true;
}

const DEFAULT_DEPS: SessionDeps = {
  connect,
  createScreen: (rex, target, render, ready, failed) => new Screen(rex, target, render, ready, failed),
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (id) => globalThis.clearTimeout(id as ReturnType<typeof globalThis.setTimeout>),
  layoutDebounceMs: 150,
  backoffBaseMs: 500,
  backoffMaxMs: 10_000,
  releaseTimeoutMs: 500,
  maxAttachRetries: 5,
};

function sameTarget(a: Target | null, b: Target | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.hostId === b.hostId &&
    a.sessionId === b.sessionId &&
    a.windowId === b.windowId &&
    a.blockId === b.blockId
  );
}

function sameGrid(a: Grid | null, b: Grid | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.cols === b.cols && a.rows === b.rows;
}

function usableGrid(g: Grid): Grid | null {
  if (!Number.isFinite(g.cols) || !Number.isFinite(g.rows)) return null;
  const cols = Math.floor(g.cols);
  const rows = Math.floor(g.rows);
  if (cols < MIN_COLS || rows < MIN_ROWS || cols > MAX_COLS || rows > MAX_ROWS) return null;
  return { cols, rows };
}

function isFatal(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'fatal' in err && (err as { fatal?: unknown }).fatal === true;
}

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

export class Session {
  private readonly update: (s: State) => void;
  private readonly deps: SessionDeps;

  // Exposed state (terminal bytes never enter state)
  private phase: State['phase'] = 'offline';
  private message = '';
  private items: Item[] = [];
  private selected: Target | null = null;
  private epoch = 0;
  private ready = false;
  private fitting = false;
  private uncertain = false;

  // Lifecycle & connection
  private active = false;
  private hidden = false;
  private manualDisconnect = false;
  private connGen = 0;
  private rex: Rex | null = null;
  private backoffAttempt = 0;
  private listInFlight = false;
  private listDirty = false;
  private readonly timers: Record<TimerKey, unknown> = {
    reconnect: null,
    layout: null,
    attachRetry: null,
  };

  // Active target attachment & screen
  private stream: Stream | null = null;
  private serverGrid: Grid | null = null;
  private mountedRender: Render | null = null;
  private screen: ScreenHandle | null = null;
  private sizeInFlight = false;
  private sizeDirty = false;
  private attachRetryAttempt = 0;

  // Layout & serialized ownership (fitting + selected is the single owner of held block)
  private viewportGrid: Grid | null = null;
  private lastRequestedGrid: Grid | null = null;
  private wantsFit = false;
  private ownershipChain: Promise<void> = Promise.resolve();
  private ownershipSeq = 0;
  private claimInFlight = false;

  // Ordered input queue isolated per epoch: writes/pastes are strictly serialized,
  // while contiguous wheel events pipeline up to MAX_INFLIGHT_WHEEL outstanding RPCs.
  private inputState: InputState = {
    epoch: -1,
    queue: [],
    inFlightSerial: false,
    inFlightWheel: 0,
  };

  constructor(update: (s: State) => void, deps?: Partial<SessionDeps>) {
    this.update = update;
    this.deps = { ...DEFAULT_DEPS, ...deps };
  }

  start(): void {
    if (this.active && !this.manualDisconnect && !this.hidden && (this.phase === 'connecting' || this.phase === 'online')) {
      return;
    }
    this.active = true;
    this.hidden = false;
    this.manualDisconnect = false;
    this.backoffAttempt = 0;
    this.openConnection();
  }

  stop(): void {
    this.active = false;
    this.hidden = false;
    this.manualDisconnect = false;
    this.clearTimer('reconnect');
    this.teardownConnection({ releaseBestEffort: true, clearSelected: true });
    this.items = [];
    this.phase = 'offline';
    this.message = '';
    this.uncertain = false;
    this.emit();
  }

  hide(): void {
    if (this.hidden) return;
    this.hidden = true;
    this.clearTimer('reconnect');
    this.wantsFit = false;
    if (this.hasInFlightInput()) this.uncertain = true;
    this.teardownConnection({ releaseBestEffort: true, clearSelected: false });
    this.phase = 'offline';
    this.message = '';
    this.emit();
  }

  show(): void {
    if (!this.hidden) return;
    this.hidden = false;
    if (!this.active || this.manualDisconnect) return;
    this.backoffAttempt = 0;
    this.wantsFit = false;
    this.openConnection();
  }

  retry(): void {
    this.active = true;
    this.hidden = false;
    this.manualDisconnect = false;
    this.backoffAttempt = 0;
    this.wantsFit = false;
    this.clearTimer('reconnect');
    this.openConnection();
  }

  disconnect(): void {
    this.manualDisconnect = true;
    this.clearTimer('reconnect');
    this.wantsFit = false;
    this.teardownConnection({ releaseBestEffort: true, clearSelected: false });
    this.phase = 'offline';
    this.message = 'Disconnected';
    this.uncertain = false;
    this.emit();
  }

  select(t: Target | null): void {
    if (t === null && this.selected === null) {
      if (this.phase === 'online') void this.refreshList(this.connGen);
      return;
    }
    if (t !== null && sameTarget(this.selected, t) && this.phase === 'online' && this.stream !== null) {
      return;
    }

    const gen = this.connGen;
    const prevOwned = this.fitting ? this.selected : null;
    this.teardownAttachment();
    this.selected = t
      ? { hostId: t.hostId, sessionId: t.sessionId, windowId: t.windowId, blockId: t.blockId }
      : null;
    this.wantsFit = t !== null;
    this.fitting = false;
    this.uncertain = false;
    this.message = '';
    const epoch = ++this.epoch;
    this.ownershipSeq++;
    this.emit();

    if (prevOwned && this.rex && !sameTarget(prevOwned, this.selected)) {
      this.enqueueRelease(gen, this.rex, prevOwned);
    }

    if (this.phase === 'online' && this.rex) {
      if (this.selected) {
        void this.attachSelected(gen, epoch);
      } else {
        void this.refreshList(gen);
      }
    }
  }

  mount(epoch: number, render: Render): () => void {
    if (epoch !== this.epoch) return () => {};
    this.mountedRender = render;
    this.maybeStartScreen(this.connGen, epoch);

    let unmounted = false;
    return () => {
      if (unmounted) return;
      unmounted = true;
      if (this.epoch === epoch && this.mountedRender === render) {
        this.mountedRender = null;
        this.stopScreen();
        if (this.ready) {
          this.ready = false;
          this.emit();
        }
      }
    };
  }

  layout(epoch: number, g: Grid): void {
    if (epoch !== this.epoch || !this.selected) return;
    const grid = usableGrid(g);
    if (!grid) return;

    this.viewportGrid = grid;
    if (!this.wantsFit && !this.fitting) return;
    if (this.claimInFlight) return;
    if (this.fitting && sameGrid(grid, this.lastRequestedGrid ?? this.serverGrid)) {
      this.clearTimer('layout');
      return;
    }
    if (this.phase !== 'online' || !this.stream) return;

    this.scheduleLayoutAction(this.connGen, epoch);
  }

  fit(epoch: number): void {
    if (epoch !== this.epoch || !this.selected || this.phase !== 'online' || !this.rex || !this.stream) {
      return;
    }
    this.wantsFit = true;
    this.clearTimer('layout');
    if (!this.viewportGrid || this.claimInFlight) return;

    if (this.fitting) {
      if (!sameGrid(this.viewportGrid, this.lastRequestedGrid ?? this.serverGrid)) {
        this.enqueueFit(this.connGen, epoch, this.selected, this.viewportGrid, false);
      }
      return;
    }
    this.enqueueFit(this.connGen, epoch, this.selected, this.viewportGrid, true);
  }

  input(epoch: number, data: string): void {
    if (data) this.enqueueInput(epoch, 'write', data);
  }

  paste(epoch: number, text: string): void {
    if (text) this.enqueueInput(epoch, 'paste', text);
  }

  submit(epoch: number, text: string): boolean {
    if (
      !text ||
      !fitsCompose(text) ||
      epoch !== this.epoch ||
      !this.ready ||
      !this.selected ||
      !this.rex ||
      this.phase !== 'online' ||
      this.hidden
    ) {
      return false;
    }
    const state = this.ensureInputState(epoch);
    const target = { ...this.selected };
    const connGen = this.connGen;
    state.queue.push(
      { kind: 'paste', text, epoch, connGen, target },
      { kind: 'write', text: '\r', epoch, connGen, target },
    );
    this.drainInput(state);
    return true;
  }

  wheel(
    epoch: number,
    deltaY: -1 | 1,
    x: number,
    y: number,
    opts?: { dropIfSaturated?: boolean },
  ): void {
    if ((deltaY !== -1 && deltaY !== 1) || !Number.isFinite(x) || !Number.isFinite(y)) return;
    if (epoch !== this.epoch || !this.ready || !this.selected || !this.rex || this.phase !== 'online' || this.hidden) {
      return;
    }
    const state = this.ensureInputState(epoch);
    const queue = state.queue;
    if (
      opts?.dropIfSaturated &&
      (state.inFlightSerial || state.inFlightWheel >= MAX_INFLIGHT_WHEEL || queue.length > 0)
    ) {
      return;
    }
    let queuedWheel = 0;
    for (const op of queue) {
      if (op.kind === 'wheel') queuedWheel++;
    }
    if (queuedWheel >= MAX_QUEUED_WHEEL) return;

    queue.push({
      kind: 'wheel',
      deltaY,
      x: Math.floor(x),
      y: Math.floor(y),
      epoch,
      connGen: this.connGen,
      target: { ...this.selected },
    });
    this.drainInput(state);
  }

  dismissWarning(): void {
    if (!this.uncertain) return;
    this.uncertain = false;
    this.emit();
  }

  private emit(): void {
    this.update({
      phase: this.phase,
      message: this.message,
      items: this.items.slice(),
      selected: this.selected ? { ...this.selected } : null,
      epoch: this.epoch,
      ready: this.ready,
      fitting: this.fitting,
      uncertain: this.uncertain,
    });
  }

  private isEpoch(gen: number, epoch: number): boolean {
    return gen === this.connGen && epoch === this.epoch;
  }

  private setTimer(key: TimerKey, fn: () => void, ms: number): void {
    this.clearTimer(key);
    this.timers[key] = this.deps.setTimeout(() => {
      this.timers[key] = null;
      fn();
    }, ms);
  }

  private clearTimer(key: TimerKey): void {
    const id = this.timers[key];
    if (id !== null) {
      this.deps.clearTimeout(id);
      this.timers[key] = null;
    }
  }

  private openConnection(): void {
    this.clearTimer('reconnect');
    this.teardownConnection({ releaseBestEffort: false, clearSelected: false });

    const gen = ++this.connGen;
    this.phase = 'connecting';
    this.message = this.backoffAttempt > 0 ? 'Reconnecting...' : 'Connecting...';
    this.emit();

    void this.connectAndBootstrap(gen);
  }

  private async connectAndBootstrap(gen: number): Promise<void> {
    let client: Rex;
    try {
      client = await this.deps.connect({
        change: () => {
          if (gen === this.connGen && this.phase === 'online') void this.refreshList(gen);
        },
        size: (blockId: string) => {
          if (gen === this.connGen && this.phase === 'online' && this.selected?.blockId === blockId) {
            void this.querySize(gen, this.epoch);
          }
        },
        lost: (error: Error) => {
          if (gen === this.connGen) this.handleConnectionLoss(error);
        },
      });
    } catch (err) {
      if (gen === this.connGen) this.handleConnectionLoss(err);
      return;
    }

    if (gen !== this.connGen) {
      client.close();
      return;
    }
    this.rex = client;

    let items: Item[];
    try {
      items = await client.list();
    } catch (err) {
      if (gen === this.connGen) this.handleConnectionLoss(err);
      return;
    }
    if (gen !== this.connGen) return;

    this.backoffAttempt = 0;
    this.items = items;
    this.phase = 'online';
    this.message = '';

    if (this.selected) {
      if (items.some((item) => sameTarget(item, this.selected))) {
        const epoch = ++this.epoch;
        this.emit();
        void this.attachSelected(gen, epoch);
      } else {
        this.selected = null;
        this.wantsFit = false;
        this.fitting = false;
        this.ready = false;
        this.epoch++;
        this.message = 'Selected terminal is no longer available';
        this.emit();
      }
      return;
    }

    this.emit();
  }

  private async refreshList(gen: number): Promise<void> {
    if (gen !== this.connGen || !this.rex) return;
    if (this.listInFlight) {
      this.listDirty = true;
      return;
    }

    this.listInFlight = true;
    try {
      do {
        this.listDirty = false;
        if (!this.rex || gen !== this.connGen) return;
        const items = await this.rex.list();
        if (gen !== this.connGen) return;
        this.items = items;

        if (this.selected && !items.some((item) => sameTarget(item, this.selected))) {
          this.teardownAttachment();
          this.selected = null;
          this.wantsFit = false;
          this.fitting = false;
          this.epoch++;
          this.ownershipSeq++;
          this.message = 'Selected terminal closed';
        }
        this.emit();
      } while (this.listDirty && gen === this.connGen);
    } catch (err) {
      if (gen === this.connGen && isFatal(err)) this.handleConnectionLoss(err);
    } finally {
      if (gen === this.connGen) this.listInFlight = false;
    }
  }

  private async attachSelected(gen: number, epoch: number): Promise<void> {
    const rex = this.rex;
    const target = this.selected;
    if (!rex || !target || !this.isEpoch(gen, epoch)) return;

    this.clearTimer('attachRetry');
    try {
      await rex.attach(target);
      if (!this.isEpoch(gen, epoch)) return;

      const sz = await rex.size(target);
      if (!this.isEpoch(gen, epoch)) return;
      this.serverGrid = { cols: sz.cols, rows: sz.rows };

      const stream = await rex.data(
        target,
        () => {
          if (this.isEpoch(gen, epoch)) this.screen?.refresh();
        },
        (error: Error) => {
          if (this.isEpoch(gen, epoch)) this.handleDataLoss(gen, epoch, error);
        },
      );

      if (!this.isEpoch(gen, epoch)) {
        stream.close();
        return;
      }

      this.stream = stream;
      this.maybeStartScreen(gen, epoch);

      if (this.wantsFit && this.viewportGrid) {
        this.scheduleLayoutAction(gen, epoch);
      }
    } catch (err) {
      if (this.isEpoch(gen, epoch)) this.handleDataLoss(gen, epoch, err);
    }
  }

  private handleDataLoss(gen: number, epoch: number, err: unknown): void {
    if (!this.isEpoch(gen, epoch)) return;
    if (isFatal(err)) {
      this.handleConnectionLoss(err);
      return;
    }

    this.closeStream();
    this.stopScreen();
    this.clearTimer('layout');
    if (this.hasInFlightInput()) this.uncertain = true;
    this.resetInputState();
    this.ready = false;
    this.wantsFit = false;
    this.message = errorMessage(err, 'Terminal stream lost');
    this.emit();

    if (
      this.active &&
      !this.hidden &&
      !this.manualDisconnect &&
      this.phase === 'online' &&
      this.attachRetryAttempt < this.deps.maxAttachRetries
    ) {
      const delay = this.backoffDelay(this.attachRetryAttempt++);
      this.setTimer(
        'attachRetry',
        () => {
          if (this.isEpoch(gen, epoch) && this.phase === 'online' && this.selected) {
            void this.attachSelected(gen, epoch);
          }
        },
        delay,
      );
    }
  }

  private maybeStartScreen(gen: number, epoch: number): void {
    if (
      !this.isEpoch(gen, epoch) ||
      !this.rex ||
      !this.selected ||
      !this.stream ||
      !this.serverGrid ||
      !this.mountedRender ||
      this.screen
    ) {
      return;
    }

    const screen = this.deps.createScreen(
      this.rex,
      this.selected,
      this.mountedRender,
      () => {
        if (!this.isEpoch(gen, epoch) || this.screen !== screen || !this.stream || this.phase !== 'online' || this.hidden) {
          return;
        }
        this.attachRetryAttempt = 0;
        if (!this.ready || this.message !== '') {
          this.ready = true;
          this.message = '';
          this.emit();
        }
      },
      (err) => {
        if (this.isEpoch(gen, epoch) && this.screen === screen) {
          this.handleDataLoss(gen, epoch, err);
        }
      },
    );
    this.screen = screen;
    screen.refresh(this.serverGrid);
  }

  private async querySize(gen: number, epoch: number): Promise<void> {
    if (!this.isEpoch(gen, epoch) || !this.rex || !this.selected) return;
    if (this.sizeInFlight) {
      this.sizeDirty = true;
      return;
    }

    this.sizeInFlight = true;
    try {
      do {
        this.sizeDirty = false;
        const rex = this.rex;
        const target = this.selected;
        if (!rex || !target || !this.isEpoch(gen, epoch)) return;

        const seqBefore = this.ownershipSeq;
        const sz = await rex.size(target);
        if (!this.isEpoch(gen, epoch)) return;

        let changed = false;

        // Only treat another owner as a reclaim once actively fitting, and skip stale checks across claims.
        if (seqBefore === this.ownershipSeq && !this.claimInFlight) {
          if (this.fitting && sz.owner !== rex.clientId) {
            this.clearTimer('layout');
            this.ownershipSeq++;
            this.wantsFit = false;
            this.lastRequestedGrid = null;
            this.fitting = false;
            changed = true;
          }
        }

        const nextGrid: Grid = { cols: sz.cols, rows: sz.rows };
        const gridChanged = !sameGrid(this.serverGrid, nextGrid);
        this.serverGrid = nextGrid;

        // Keep ready stable across normal resizes on a healthy connection so mobile input does not blur.
        if (gridChanged && this.screen) {
          this.screen.refresh(nextGrid);
        }

        if (changed) this.emit();
      } while (this.sizeDirty && this.isEpoch(gen, epoch));
    } catch (err) {
      if (this.isEpoch(gen, epoch) && isFatal(err)) this.handleConnectionLoss(err);
    } finally {
      if (this.isEpoch(gen, epoch)) this.sizeInFlight = false;
    }
  }

  private scheduleLayoutAction(gen: number, epoch: number): void {
    this.setTimer(
      'layout',
      () => {
        if (
          !this.isEpoch(gen, epoch) ||
          this.phase !== 'online' ||
          !this.selected ||
          !this.stream ||
          !this.viewportGrid ||
          this.claimInFlight
        ) {
          return;
        }
        if (!this.fitting && !this.wantsFit) return;
        this.enqueueFit(gen, epoch, this.selected, this.viewportGrid, !this.fitting);
      },
      this.deps.layoutDebounceMs,
    );
  }

  private enqueueRelease(gen: number, rex: Rex, target: Target): void {
    this.ownershipChain = this.ownershipChain.then(async () => {
      if (gen !== this.connGen || this.rex !== rex) return;
      try {
        await rex.release(target);
      } catch (err) {
        if (gen === this.connGen && this.rex === rex) {
          // Uncertain release must close the connection so server drops ownership.
          this.handleConnectionLoss(err, 'Failed to release terminal ownership');
        }
      }
    });
  }

  private enqueueFit(gen: number, epoch: number, target: Target, fallbackGrid: Grid, claim: boolean): void {
    const seq = claim ? ++this.ownershipSeq : this.ownershipSeq;
    const stillValid = (): boolean =>
      this.isEpoch(gen, epoch) &&
      seq === this.ownershipSeq &&
      sameTarget(this.selected, target) &&
      (claim ? this.wantsFit : this.fitting);

    this.ownershipChain = this.ownershipChain.then(async () => {
      const rex = this.rex;
      if (!rex || !stillValid()) return;

      const desired = this.viewportGrid ? { ...this.viewportGrid } : { ...fallbackGrid };
      if (!claim && sameGrid(desired, this.lastRequestedGrid ?? this.serverGrid)) return;

      if (claim) this.claimInFlight = true;
      try {
        await rex.resize(target, desired);
        if (!stillValid()) return;
        this.lastRequestedGrid = desired;

        if (claim) {
          await rex.take(target);
          if (!stillValid()) {
            // Selection or intent changed while take was in flight; release immediately.
            if (gen === this.connGen && this.rex === rex) {
              try {
                await rex.release(target);
              } catch (err) {
                if (gen === this.connGen && this.rex === rex) {
                  this.handleConnectionLoss(err, 'Failed to release terminal ownership');
                }
              }
            }
            return;
          }
          this.ownershipSeq++;
          if (!this.fitting) {
            this.fitting = true;
            this.emit();
          }

          // If a newer viewport layout arrived mid-take, follow up with a resize instead of releasing.
          if (this.viewportGrid && !sameGrid(this.viewportGrid, desired)) {
            this.enqueueFit(gen, epoch, target, this.viewportGrid, false);
          }
        }

        if (!sameGrid(this.serverGrid, desired)) {
          void this.querySize(gen, epoch);
        }
      } catch (err) {
        if (!this.isEpoch(gen, epoch)) return;
        if (isFatal(err)) {
          this.handleConnectionLoss(err);
        } else if (claim) {
          this.wantsFit = false;
          this.lastRequestedGrid = null;
          if (this.fitting) {
            this.fitting = false;
            this.emit();
          }
        }
      } finally {
        if (claim) this.claimInFlight = false;
      }
    });
  }

  private enqueueInput(epoch: number, kind: 'write' | 'paste', text: string): void {
    if (epoch !== this.epoch || !this.ready || !this.selected || !this.rex || this.phase !== 'online' || this.hidden) {
      return;
    }
    const state = this.ensureInputState(epoch);
    const queue = state.queue;
    const target = { ...this.selected };
    const last = queue.length > 0 ? queue[queue.length - 1] : undefined;

    // Coalesce adjacent pending printable text writes while a prior write awaits ack.
    if (
      kind === 'write' &&
      last &&
      last.kind === 'write' &&
      last.epoch === epoch &&
      last.connGen === this.connGen &&
      sameTarget(last.target, target) &&
      isCoalescableText(last.text) &&
      isCoalescableText(text) &&
      utf8ByteLength(last.text) + utf8ByteLength(text) <= MAX_COALESCE_BYTES
    ) {
      last.text += text;
    } else {
      queue.push({ kind, text, epoch, connGen: this.connGen, target });
    }

    this.drainInput(state);
  }

  private drainInput(state: InputState): void {
    while (state === this.inputState && state.queue.length > 0) {
      if (state.inFlightSerial) return;

      const head = state.queue[0]!;
      if (head.kind === 'wheel') {
        if (state.inFlightWheel >= MAX_INFLIGHT_WHEEL) return;
      } else if (state.inFlightWheel > 0) {
        return;
      }

      const op = state.queue.shift()!;
      const rex = this.rex;
      if (!this.isEpoch(op.connGen, op.epoch) || !this.ready || !rex || !sameTarget(this.selected, op.target)) {
        continue;
      }

      if (op.kind === 'wheel') {
        state.inFlightWheel++;
      } else {
        state.inFlightSerial = true;
      }

      this.screen?.interact?.();
      this.dispatchInput(state, rex, op);
    }
  }

  private dispatchInput(state: InputState, rex: Rex, op: InputOp): void {
    let rpc: Promise<void>;
    try {
      if (op.kind === 'write') {
        rpc = rex.write(op.target, op.text);
      } else if (op.kind === 'paste') {
        rpc = rex.paste(op.target, op.text);
      } else {
        rpc = rex.wheel(op.target, op.deltaY, op.x, op.y);
      }
    } catch (err) {
      rpc = Promise.reject(err);
    }

    void rpc.then(
      () => {
        this.finishInput(state, op);
      },
      (err) => {
        // Ambiguous delivery: never replay and drop only this epoch's queued input.
        state.queue = [];
        if (this.isEpoch(op.connGen, op.epoch)) {
          if (this.active && !this.manualDisconnect && !this.uncertain) {
            this.uncertain = true;
            this.emit();
          }
          if (isFatal(err)) {
            this.handleConnectionLoss(err);
          }
        }
        this.finishInput(state, op);
      },
    );
  }

  private finishInput(state: InputState, op: InputOp): void {
    if (op.kind === 'wheel') {
      state.inFlightWheel--;
    } else {
      state.inFlightSerial = false;
    }
    this.drainInput(state);
  }

  private handleConnectionLoss(err: unknown, fallback = 'Connection lost'): void {
    const fatal = isFatal(err);
    const msg = errorMessage(err, fallback);
    if (this.hasInFlightInput()) this.uncertain = true;
    this.wantsFit = false;
    this.teardownConnection({ releaseBestEffort: false, clearSelected: false });

    this.phase = fatal ? 'error' : 'offline';
    this.message = msg;
    this.emit();

    if (!fatal && this.active && !this.hidden && !this.manualDisconnect) {
      const delay = this.backoffDelay(this.backoffAttempt++);
      this.setTimer(
        'reconnect',
        () => {
          if (this.active && !this.hidden && !this.manualDisconnect) this.openConnection();
        },
        delay,
      );
    }
  }

  private teardownConnection(opts: { releaseBestEffort: boolean; clearSelected: boolean }): void {
    this.connGen++;
    this.ownershipSeq++;
    this.claimInFlight = false;
    this.listInFlight = false;
    this.listDirty = false;

    const oldRex = this.rex;
    const prevOwned = this.fitting ? this.selected : null;
    this.rex = null;

    this.teardownAttachment();
    this.fitting = false;
    if (opts.clearSelected) {
      this.selected = null;
      this.wantsFit = false;
    }
    this.epoch++;

    if (oldRex) {
      if (opts.releaseBestEffort && prevOwned) {
        this.closeRexBestEffort(oldRex, prevOwned);
      } else {
        oldRex.close();
      }
    }
  }

  private closeRexBestEffort(rex: Rex, target: Target): void {
    let closed = false;
    const closeOnce = (): void => {
      if (closed) return;
      closed = true;
      rex.close();
    };
    const timer = this.deps.setTimeout(closeOnce, this.deps.releaseTimeoutMs);
    void rex
      .release(target)
      .catch(() => {})
      .finally(() => {
        this.deps.clearTimeout(timer);
        closeOnce();
      });
  }

  private teardownAttachment(): void {
    this.clearTimer('layout');
    this.clearTimer('attachRetry');
    this.closeStream();
    this.stopScreen();
    this.serverGrid = null;
    this.mountedRender = null;
    this.viewportGrid = null;
    this.lastRequestedGrid = null;
    this.sizeInFlight = false;
    this.sizeDirty = false;
    this.attachRetryAttempt = 0;
    this.resetInputState();
    this.ready = false;
  }

  private ensureInputState(epoch: number): InputState {
    if (this.inputState.epoch !== epoch) {
      this.inputState = { epoch, queue: [], inFlightSerial: false, inFlightWheel: 0 };
    }
    return this.inputState;
  }

  private hasInFlightInput(): boolean {
    return this.inputState.inFlightSerial || this.inputState.inFlightWheel > 0;
  }

  private resetInputState(): void {
    this.inputState = { epoch: -1, queue: [], inFlightSerial: false, inFlightWheel: 0 };
  }

  private closeStream(): void {
    const s = this.stream;
    this.stream = null;
    s?.close();
  }

  private stopScreen(): void {
    const sc = this.screen;
    this.screen = null;
    sc?.stop();
  }

  private backoffDelay(attempt: number): number {
    return Math.min(this.deps.backoffBaseMs * 2 ** Math.min(attempt, 10), this.deps.backoffMaxMs);
  }
}

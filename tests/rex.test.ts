import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { version as CLIENT_VERSION } from '../package.json';
import {
  connect,
  RexError,
  type Hooks,
  type Target,
  type WebSocketCtor,
  type WebSocketLike,
} from '../src/lib/rex';

type Listener = (event: any) => void;

class FakeWebSocket implements WebSocketLike {
  readonly url: string;
  readonly protocols: string | string[] | undefined;
  readyState = 0; // CONNECTING
  extensions = '';
  binaryType = 'blob';
  sent: Array<string | Uint8Array> = [];
  closeCalls: Array<{ code?: number; reason?: string }> = [];
  private listeners = new Map<string, Set<Listener>>();

  constructor(url: string, protocols?: string | string[]) {
    this.url = url;
    this.protocols = protocols;
  }

  addEventListener(type: string, listener: Listener): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: Listener): void {
    this.listeners.get(type)?.delete(listener);
  }

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (typeof data === 'string') {
      this.sent.push(data);
    } else if (data instanceof ArrayBuffer) {
      this.sent.push(new Uint8Array(data.slice(0)));
    } else {
      this.sent.push(new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)));
    }
    onFakeSend?.(this, this.sent[this.sent.length - 1]);
  }

  close(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason });
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close', { code: code ?? 1000, reason: reason ?? '' });
  }

  open(): void {
    this.readyState = 1;
    this.emit('open', {});
  }

  receiveText(obj: unknown): void {
    this.emit('message', { data: typeof obj === 'string' ? obj : JSON.stringify(obj) });
  }

  receiveBinary(bytes: Uint8Array): void {
    const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    this.emit('message', { data: buf });
  }

  serverClose(code: number, reason = ''): void {
    this.readyState = 3;
    this.emit('close', { code, reason });
  }

  emitError(): void {
    this.emit('error', {});
  }

  private emit(type: string, event: any): void {
    const set = this.listeners.get(type);
    if (!set) return;
    for (const fn of [...set]) {
      fn(event);
    }
  }
}

let onFakeSend: ((ws: FakeWebSocket, data: string | Uint8Array) => void) | null = null;

function createWsFactory(onCreate?: (ws: FakeWebSocket) => void) {
  const sockets: FakeWebSocket[] = [];
  const Ctor = class extends FakeWebSocket {
    constructor(url: string, protocols?: string | string[]) {
      super(url, protocols);
      sockets.push(this);
      onCreate?.(this);
    }
  } as unknown as WebSocketCtor;
  return { Ctor, sockets };
}

function makeWelcome(overrides: Record<string, unknown> = {}) {
  return {
    type: 'welcome',
    protocol: 'rex.control.v1',
    api_revision: 31,
    limits: { max_message_bytes: 1_048_576 },
    client: { id: 'client:me', reconnect_token: 'secret-token' },
    ...overrides,
  };
}

function makeView(
  sessionId: string,
  revision: number,
  label: string,
  blocks: Array<{
    windowId?: string;
    windowLabel?: string;
    blockId: string;
    label?: string;
    creator?: string;
  }>,
) {
  return {
    session_id: sessionId,
    revision,
    label,
    active_window_id: blocks[0]?.windowId ?? 'window:1',
    windows: [
      {
        window_id: blocks[0]?.windowId ?? 'window:1',
        label: blocks[0]?.windowLabel ?? 'Main',
        layers: [
          {
            layer_id: 'layer:1',
            kind: 'tiled',
            bounds: [0, 0, 1, 1],
            layout: null,
            blocks: blocks.map((b) => ({
              block_id: b.blockId,
              label: b.label ?? 'Shell',
              creator_name: b.creator ?? 'com.superlogical.terminal',
            })),
          },
        ],
      },
    ],
  };
}

function makeBootstrapPayload(overrides: Record<string, unknown> = {}) {
  return {
    client_id: 'client:me',
    server_status: {
      pid: 1234,
      instance_id: 'inst-1',
      host_id: 'host-1',
      started_at: '2026-12-26T00:00:00Z',
      exit_empty: false,
      session_count: 1,
      config: { generation: 1, hash: 'abc' },
    },
    attach_all: {
      sessions: [{ session_id: 'session:1', label: 'work' }],
    },
    selected_session: {
      session: { session_id: 'session:1', label: 'work' },
      view: makeView('session:1', 5, 'work', [{ blockId: 'block:1', label: 'Shell' }]),
    },
    ...overrides,
  };
}

function makeDataWelcome(): Uint8Array {
  const bytes = new Uint8Array(32);
  bytes[0] = 0x81;
  bytes[31] = 1; // non-zero channel nonce
  return bytes;
}

function makeHooks() {
  const events = {
    changes: 0,
    sizes: [] as string[],
    lost: [] as Error[],
  };
  const hooks: Hooks = {
    change: () => {
      events.changes++;
    },
    size: (blockId) => {
      events.sizes.push(blockId);
    },
    lost: (err) => {
      events.lost.push(err);
    },
  };
  return { hooks, events };
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe('rex.ts API 31 wire client', () => {
  it('completes control hello + bootstrap and exposes hostId/clientId', async () => {
    const { hooks } = makeHooks();
    const { Ctor, sockets } = createWsFactory((ws) => {
      queueMicrotask(() => ws.open());
    });

    onFakeSend = (ws, data) => {
      if (typeof data !== 'string') return;
      const msg = JSON.parse(data);
      if (msg.type === 'hello') {
        assert.ok(new TextEncoder().encode(data).byteLength < 512);
        assert.equal(msg.api_revision, 31);
        assert.equal(msg.api_min_revision, 31);
        assert.deepEqual(msg.client, {
          kind: 'app',
          platform: 'web',
          name: 'rex-web',
          version: CLIENT_VERSION,
        });
        ws.receiveText(makeWelcome());
      } else if (msg.type === 'request' && msg.method === 'session.bootstrap') {
        assert.equal(msg.id, '1');
        assert.deepEqual(msg.payload, { event_scope: 'session' });
        ws.receiveText({
          type: 'response',
          id: msg.id,
          seq: 0,
          payload: makeBootstrapPayload(),
        });
      }
    };

    const rex = await connect(hooks, { origin: 'https://rex.test', WebSocket: Ctor });
    assert.equal(sockets[0].url, 'wss://rex.test/api/control');
    assert.deepEqual(sockets[0].protocols, ['rex.control.v1']);
    assert.equal(rex.hostId, 'host-1');
    assert.equal(rex.clientId, 'client:me');
    rex.close();
  });

  it('requests 96 KiB blob_read headroom when negotiated max_message_bytes allows it', async () => {
    const { hooks } = makeHooks();
    const { Ctor } = createWsFactory((ws) => queueMicrotask(() => ws.open()));
    let blobArgs: Record<string, unknown> | null = null;

    onFakeSend = (ws, data) => {
      if (typeof data !== 'string') return;
      const msg = JSON.parse(data);
      if (msg.type === 'hello') {
        ws.receiveText(makeWelcome({ limits: { max_message_bytes: 1_048_576 } }));
      } else if (msg.method === 'session.bootstrap') {
        ws.receiveText({ type: 'response', id: msg.id, seq: 0, payload: makeBootstrapPayload() });
      } else if (msg.method === 'com.superlogical.terminal.blob_read') {
        blobArgs = msg.payload.args;
        ws.receiveText({
          type: 'response',
          id: msg.id,
          seq: 1,
          payload: { id: 7, data: 'tail', total: 100_000, eof: true },
        });
      }
    };

    const rex = await connect(hooks, { origin: 'http://localhost', WebSocket: Ctor });
    const t: Target = { hostId: 'host-1', sessionId: 'session:1', windowId: 'window:1', blockId: 'block:1' };
    await rex.blob(t, 7, 50_848);
    assert.deepEqual(blobArgs, { id: 7, offset: 50_848, max_bytes: 98_304 });
    rex.close();
  });

  it('rejects incompatible revision, bad protocol, bad limits, and handshake timeout', async () => {
    const { hooks } = makeHooks();

    // Unsupported revision
    {
      const { Ctor } = createWsFactory((ws) => queueMicrotask(() => ws.open()));
      onFakeSend = (ws, data) => {
        if (typeof data === 'string' && JSON.parse(data).type === 'hello') {
          ws.receiveText(makeWelcome({ api_revision: 30 }));
        }
      };
      await assert.rejects(
        connect(hooks, { origin: 'http://localhost', WebSocket: Ctor }),
        (err: unknown) => err instanceof RexError && err.fatal === true && /31/.test(err.message),
      );
    }

    // Wrong protocol
    {
      const { Ctor } = createWsFactory((ws) => queueMicrotask(() => ws.open()));
      onFakeSend = (ws, data) => {
        if (typeof data === 'string' && JSON.parse(data).type === 'hello') {
          ws.receiveText(makeWelcome({ protocol: 'wrong.v1' }));
        }
      };
      await assert.rejects(
        connect(hooks, { origin: 'http://localhost', WebSocket: Ctor }),
        (err: unknown) => err instanceof RexError && err.fatal === true,
      );
    }

    // Server closes with 1008 no common API revision
    {
      const { Ctor } = createWsFactory((ws) => queueMicrotask(() => ws.open()));
      onFakeSend = (ws, data) => {
        if (typeof data === 'string' && JSON.parse(data).type === 'hello') {
          ws.serverClose(1008, 'no common API revision: update client');
        }
      };
      await assert.rejects(
        connect(hooks, { origin: 'http://localhost', WebSocket: Ctor }),
        (err: unknown) => err instanceof RexError && err.fatal === true && /revision/i.test(err.message),
      );
    }

    // Handshake timeout
    {
      const { Ctor, sockets } = createWsFactory((ws) => queueMicrotask(() => ws.open()));
      onFakeSend = null;
      await assert.rejects(
        connect(hooks, { origin: 'http://localhost', WebSocket: Ctor, handshakeTimeoutMs: 25 }),
        (err: unknown) => err instanceof RexError && err.fatal === false && /timed out/i.test(err.message),
      );
      assert.equal(sockets[0].readyState, 3);
    }
  });

  it('lists terminals across sessions, filters non-terminals, bounds title concurrency, and refreshes unattached titles', async () => {
    const { hooks, events } = makeHooks();
    const { Ctor, sockets } = createWsFactory((ws) => queueMicrotask(() => ws.open()));

    let inFlightTitles = 0;
    let maxInFlightTitles = 0;
    const titleCalls = new Map<string, number>();
    let unattachedTitle = 'vim main.ts';

    onFakeSend = (ws, data) => {
      if (typeof data !== 'string') return;
      const msg = JSON.parse(data);
      if (msg.type === 'hello') {
        ws.receiveText(makeWelcome());
      } else if (msg.method === 'session.bootstrap') {
        ws.receiveText({
          type: 'response',
          id: msg.id,
          seq: 1,
          payload: makeBootstrapPayload({
            attach_all: {
              sessions: [
                { session_id: 'session:1', label: 'attached' },
                { session_id: 'session:2', label: 'unattached' },
              ],
            },
            selected_session: {
              session: { session_id: 'session:1', label: 'attached' },
              view: makeView('session:1', 1, 'attached', [
                { blockId: 'block:1', label: 'Shell' },
                { blockId: 'block:tun', label: 'Tunnel', creator: 'com.superlogical.tunnel' },
              ]),
            },
          }),
        });
      } else if (msg.method === 'session.view') {
        assert.equal(msg.payload.session_id, 'session:2');
        ws.receiveText({
          type: 'response',
          id: msg.id,
          seq: 2,
          payload: makeView('session:2', 3, 'unattached', [
            { blockId: 'block:2' },
            { blockId: 'block:3' },
            { blockId: 'block:4' },
            { blockId: 'block:5' },
            { blockId: 'block:6' },
          ]),
        });
      } else if (msg.method === 'com.superlogical.terminal.title') {
        const bid = msg.payload.block_id as string;
        titleCalls.set(bid, (titleCalls.get(bid) ?? 0) + 1);
        inFlightTitles++;
        maxInFlightTitles = Math.max(maxInFlightTitles, inFlightTitles);
        setTimeout(() => {
          inFlightTitles--;
          ws.receiveText({
            type: 'response',
            id: msg.id,
            seq: 2,
            payload: { title: bid === 'block:2' ? unattachedTitle : `title-${bid}` },
          });
        }, 5);
      }
    };

    const rex = await connect(hooks, { origin: 'http://localhost', WebSocket: Ctor });
    const items = await rex.list();

    assert.equal(items.length, 6);
    assert.ok(!items.some((i) => i.blockId === 'block:tun'));
    assert.ok(maxInFlightTitles <= 4, `expected <= 4 concurrent title RPCs, got ${maxInFlightTitles}`);
    assert.equal(items.find((i) => i.blockId === 'block:1')?.title, 'title-block:1');
    assert.equal(items.find((i) => i.blockId === 'block:2')?.title, 'vim main.ts');

    // Live title_changed on attached session updates cache and fires coalesced change
    sockets[0].receiveText({
      type: 'event',
      seq: 3,
      payload: {
        type: 'session_event',
        payload: {
          session_id: 'session:1',
          event: {
            type: 'block_event',
            payload: {
              block_id: 'block:1',
              creator_name: 'com.superlogical.terminal',
              name: 'title_changed',
              payload: { title: 'cargo test' },
            },
          },
        },
      },
    });
    await flushMicrotasks();
    assert.equal(events.changes, 1);

    // Unattached session title changed without event_scope:"session" pushing it
    unattachedTitle = 'htop';
    const items2 = await rex.list();
    assert.equal(items2.find((i) => i.blockId === 'block:1')?.title, 'cargo test');
    assert.equal(titleCalls.get('block:1'), 1, 'attached session should not re-fetch cached title');
    assert.equal(items2.find((i) => i.blockId === 'block:2')?.title, 'htop');
    assert.equal(titleCalls.get('block:2'), 2, 'unattached session should refresh title on list()');

    rex.close();
  });

  it('reconciles bootstrap seq, ignores stale session_view_changed revisions, and coalesces event bursts', async () => {
    const { hooks, events } = makeHooks();
    const { Ctor, sockets } = createWsFactory((ws) => queueMicrotask(() => ws.open()));
    let viewCalls = 0;

    onFakeSend = (ws, data) => {
      if (typeof data !== 'string') return;
      const msg = JSON.parse(data);
      if (msg.type === 'hello') {
        ws.receiveText(makeWelcome());
      } else if (msg.method === 'session.bootstrap') {
        // Event with seq <= 10 arrives before bootstrap response (must be discarded)
        ws.receiveText({
          type: 'event',
          seq: 10,
          payload: {
            type: 'session_created',
            payload: { session: { session_id: 'session:stale', label: 'stale' } },
          },
        });
        // Event with seq > 10 arrives before bootstrap response (must be applied)
        ws.receiveText({
          type: 'event',
          seq: 11,
          payload: {
            type: 'session_created',
            payload: { session: { session_id: 'session:new', label: 'fresh' } },
          },
        });
        ws.receiveText({
          type: 'response',
          id: msg.id,
          seq: 10,
          payload: makeBootstrapPayload(),
        });
      } else if (msg.method === 'session.view') {
        viewCalls++;
        const sid = msg.payload.session_id as string;
        ws.receiveText({
          type: 'response',
          id: msg.id,
          seq: 12,
          payload: makeView(sid, 6, sid, [{ blockId: `block:${sid}` }]),
        });
      } else if (msg.method === 'com.superlogical.terminal.title') {
        ws.receiveText({ type: 'response', id: msg.id, seq: 12, payload: { title: '' } });
      }
    };

    const rex = await connect(hooks, { origin: 'http://localhost', WebSocket: Ctor });
    const items = await rex.list();
    assert.ok(!items.some((i) => i.sessionId === 'session:stale'), 'seq <= bootSeq must be ignored');
    assert.ok(items.some((i) => i.sessionId === 'session:new'), 'seq > bootSeq must be applied');
    assert.equal(viewCalls, 1);

    // Stale revision <= 5 on session:1 must be ignored completely
    sockets[0].receiveText({
      type: 'event',
      seq: 13,
      payload: {
        type: 'session_event',
        payload: {
          session_id: 'session:1',
          event: { type: 'session_view_changed', payload: { revision: 5 } },
        },
      },
    });
    await flushMicrotasks();
    assert.equal(events.changes, 0);

    // Burst of higher revisions should coalesce into one change notification
    for (const rev of [6, 7, 8]) {
      sockets[0].receiveText({
        type: 'event',
        seq: 13 + rev,
        payload: {
          type: 'session_event',
          payload: {
            session_id: 'session:1',
            event: { type: 'session_view_changed', payload: { revision: rev } },
          },
        },
      });
    }
    await flushMicrotasks();
    assert.equal(events.changes, 1);

    rex.close();
  });

  it('routes size_changed and block_owner_changed to hooks.size and verifies all typed RPCs', async () => {
    const { hooks, events } = makeHooks();
    const { Ctor, sockets } = createWsFactory((ws) => queueMicrotask(() => ws.open()));
    const seenRequests: Array<{ method: string; payload: any }> = [];
    let ownOwner = 'client:me';

    onFakeSend = (ws, data) => {
      if (typeof data !== 'string') return;
      const msg = JSON.parse(data);
      if (msg.type === 'hello') {
        ws.receiveText(makeWelcome({ limits: { max_message_bytes: 65_536 } }));
        return;
      }
      seenRequests.push({ method: msg.method, payload: msg.payload });

      switch (msg.method) {
        case 'session.bootstrap':
          ws.receiveText({ type: 'response', id: msg.id, seq: 0, payload: makeBootstrapPayload() });
          break;
        case 'session.attach':
          ws.receiveText({ type: 'response', id: msg.id, seq: 1, payload: {} });
          break;
        case 'com.superlogical.terminal.size':
          ws.receiveText({
            type: 'response',
            id: msg.id,
            seq: 1,
            payload: { columns: 80, rows: 24, owner: 'client:desktop', desired: [] },
          });
          break;
        case 'com.superlogical.terminal.resize':
        case 'session.disown_block':
        case 'com.superlogical.terminal.write':
        case 'block.event':
          ws.receiveText({ type: 'response', id: msg.id, seq: 1, payload: {} });
          break;
        case 'session.own_block':
          ws.receiveText({
            type: 'response',
            id: msg.id,
            seq: 1,
            payload: { blocks: [{ block_id: 'block:1', owner: ownOwner }] },
          });
          break;
        case 'com.superlogical.terminal.format':
          ws.receiveText({
            type: 'response',
            id: msg.id,
            seq: 1,
            payload: { content: 'hello\r\n', id: 42, total: 12000, eof: false },
          });
          break;
        case 'com.superlogical.terminal.blob_read':
          ws.receiveText({
            type: 'response',
            id: msg.id,
            seq: 1,
            payload: { id: 42, data: 'tail\r\n', total: 12000, eof: true },
          });
          break;
      }
    };

    const rex = await connect(hooks, { origin: 'http://localhost', WebSocket: Ctor });
    const t1: Target = { hostId: 'host-1', sessionId: 'session:1', windowId: 'window:1', blockId: 'block:1' };
    const t2: Target = { hostId: 'host-1', sessionId: 'session:2', windowId: 'window:2', blockId: 'block:2' };

    // attach skips already-attached selected_session, calls RPC for session:2 once
    await rex.attach(t1);
    await rex.attach(t2);
    await rex.attach(t2);
    assert.equal(seenRequests.filter((r) => r.method === 'session.attach').length, 1);

    // size
    assert.deepEqual(await rex.size(t1), { cols: 80, rows: 24, owner: 'client:desktop' });

    // resize
    await rex.resize(t1, { cols: 56, rows: 28 });
    assert.deepEqual(seenRequests.at(-1)?.payload, {
      session_id: 'session:1',
      block_id: 'block:1',
      args: { columns: 56, rows: 28 },
    });

    // take succeeds when owner matches clientId and blockId
    await rex.take(t1);
    assert.deepEqual(seenRequests.at(-1)?.payload, {
      session_id: 'session:1',
      block_ids: ['block:1'],
      mode: 'take',
    });

    // take fails when server returns another owner
    ownOwner = 'client:other';
    await assert.rejects(rex.take(t1), (err: unknown) => err instanceof RexError && !err.fatal);

    // release
    await rex.release(t1);
    assert.deepEqual(seenRequests.at(-1)?.payload, {
      session_id: 'session:1',
      block_ids: ['block:1'],
    });

    // write + max_message_bytes guard
    await rex.write(t1, 'ls\r');
    assert.deepEqual(seenRequests.at(-1)?.payload, {
      session_id: 'session:1',
      block_id: 'block:1',
      args: { data: 'ls\r' },
    });
    const sentBeforeOversize = sockets[0].sent.length;
    await assert.rejects(
      rex.write(t1, 'x'.repeat(70_000)),
      (err: unknown) => err instanceof RexError && err.code === 'too_large' && !err.fatal,
    );
    assert.equal(sockets[0].sent.length, sentBeforeOversize, 'oversized request must not be sent');

    // paste
    await rex.paste(t1, 'hello\nworld');
    assert.deepEqual(seenRequests.at(-1)?.payload, {
      session_id: 'session:1',
      block_id: 'block:1',
      event: { type: 'paste', payload: { text: 'hello\nworld' } },
    });

    // wheel
    await rex.wheel(t1, -1, 10, 5);
    assert.deepEqual(seenRequests.at(-1)?.payload, {
      session_id: 'session:1',
      block_id: 'block:1',
      event: { type: 'wheel', payload: { delta_y: -1, x: 10, y: 5 } },
    });
    await rex.wheel(t1, 1, -2.5, 3.9);
    assert.deepEqual(seenRequests.at(-1)?.payload, {
      session_id: 'session:1',
      block_id: 'block:1',
      event: { type: 'wheel', payload: { delta_y: 1, x: 0, y: 3 } },
    });

    // format + blob
    const fmt = await rex.format(t1);
    assert.deepEqual(fmt, { content: 'hello\r\n', id: 42, total: 12000 });
    assert.deepEqual(seenRequests.at(-1)?.payload.args, {
      format: 'vt',
      trim: false,
      unwrap: false,
      extra_cursor: true,
      extra_modes: true,
      max_bytes: 32768,
    });

    const bl = await rex.blob(t1, 42, 8192);
    assert.deepEqual(bl, { content: 'tail\r\n', eof: true });
    assert.deepEqual(seenRequests.at(-1)?.payload.args, {
      id: 42,
      offset: 8192,
      max_bytes: 61_440,
    });

    // size_changed and block_owner_changed both fire hooks.size
    sockets[0].receiveText({
      type: 'event',
      seq: 2,
      payload: {
        type: 'session_event',
        payload: {
          session_id: 'session:1',
          event: {
            type: 'block_event',
            payload: { block_id: 'block:1', creator_name: 'com.superlogical.terminal', name: 'size_changed' },
          },
        },
      },
    });
    sockets[0].receiveText({
      type: 'event',
      seq: 3,
      payload: {
        type: 'session_event',
        payload: {
          session_id: 'session:1',
          event: {
            type: 'block_owner_changed',
            payload: { block_id: 'block:1', owner: 'client:desktop', previous: 'client:me', reason: 'take' },
          },
        },
      },
    });
    assert.deepEqual(events.sizes, ['block:1', 'block:1']);

    rex.close();
  });

  it('handles binary /api/data handshake, retries once on 0x82 0x02 with fresh ticket, notifies dirty/loss, and suppresses on close', async () => {
    const { hooks } = makeHooks();
    const { Ctor, sockets } = createWsFactory((ws) => queueMicrotask(() => ws.open()));
    let ticketNum = 0;
    const tickets = ['AAECAwQFBgcICQoLDA0ODw', 'EBESExQVFhcYGRobHB0eHw'];

    onFakeSend = (ws, data) => {
      if (typeof data === 'string') {
        const msg = JSON.parse(data);
        if (msg.type === 'hello') {
          ws.receiveText(makeWelcome());
        } else if (msg.method === 'session.bootstrap') {
          ws.receiveText({ type: 'response', id: msg.id, seq: 0, payload: makeBootstrapPayload() });
        } else if (msg.method === 'data.connect') {
          assert.equal(msg.payload.data_ref_id, 'terminal');
          assert.equal(msg.payload.subprotocol, 'rex.data.terminal.v1');
          ws.receiveText({
            type: 'response',
            id: msg.id,
            seq: 1,
            payload: { ticket: tickets[ticketNum++], expires_in_ms: 60000 },
          });
        }
      } else {
        // Binary HELLO on /api/data
        assert.equal(ws.url, 'ws://localhost/api/data');
        assert.deepEqual(ws.protocols, ['rex.data.terminal.v1']);
        assert.equal(ws.binaryType, 'arraybuffer');
        assert.equal(data.length, 17);
        assert.equal(data[0], 0x01);
        if (ticketNum === 1) {
          assert.equal(data[1], 0x00);
          ws.receiveBinary(new Uint8Array([0x82, 0x02])); // already connected -> retry once
        } else {
          assert.equal(data[1], 0x10);
          ws.receiveBinary(makeDataWelcome());
        }
      }
    };

    const rex = await connect(hooks, {
      origin: 'http://localhost',
      WebSocket: Ctor,
      dataRetryDelayMs: 10,
    });
    const t: Target = { hostId: 'host-1', sessionId: 'session:1', windowId: 'window:1', blockId: 'block:1' };

    let dirtyCount = 0;
    const losses: Error[] = [];
    const stream = await rex.data(
      t,
      () => dirtyCount++,
      (err) => losses.push(err),
    );
    assert.equal(ticketNum, 2, 'must request a fresh ticket after 0x82 0x02');

    // Post-welcome binary frames signal dirty
    const dataWs = sockets[sockets.length - 1];
    dataWs.receiveBinary(new Uint8Array([0x47, 0x48, 0x4f, 0x53, 0x54]));
    dataWs.receiveBinary(new Uint8Array([0x61]));
    assert.equal(dirtyCount, 2);

    // Explicit stream.close() suppresses onLoss and onDirty
    stream.close();
    dataWs.receiveBinary(new Uint8Array([0x62]));
    dataWs.serverClose(1006, 'gone');
    assert.equal(dirtyCount, 2);
    assert.equal(losses.length, 0);

    // Unexpected post-welcome close triggers onLoss once
    ticketNum = 1; // reuse second ticket path -> immediate welcome
    const losses2: Error[] = [];
    await rex.data(t, () => {}, (err) => losses2.push(err));
    const dataWs2 = sockets[sockets.length - 1];
    dataWs2.serverClose(1006, 'network dropped');
    assert.equal(losses2.length, 1);
    assert.match(losses2[0].message, /1006/);

    rex.close();
  });

  it('surfaces RPC timeouts, control loss, and suppresses lost on close()', async () => {
    const { hooks, events } = makeHooks();
    const { Ctor, sockets } = createWsFactory((ws) => queueMicrotask(() => ws.open()));

    onFakeSend = (ws, data) => {
      if (typeof data !== 'string') return;
      const msg = JSON.parse(data);
      if (msg.type === 'hello') {
        ws.receiveText(makeWelcome());
      } else if (msg.method === 'session.bootstrap') {
        ws.receiveText({ type: 'response', id: msg.id, seq: 0, payload: makeBootstrapPayload() });
      }
      // Deliberately drop terminal.size to trigger RPC timeout
    };

    const rex = await connect(hooks, {
      origin: 'http://localhost',
      WebSocket: Ctor,
      rpcTimeoutMs: 25,
    });
    const t: Target = { hostId: 'host-1', sessionId: 'session:1', windowId: 'window:1', blockId: 'block:1' };

    await assert.rejects(
      rex.size(t),
      (err: unknown) => err instanceof RexError && err.code === 'timeout' && !err.fatal,
    );

    // Explicit close suppresses lost
    rex.close();
    sockets[0].serverClose(1006, 'after close');
    assert.equal(events.lost.length, 0);

    // Unexpected server close after bootstrap fires lost once
    const { hooks: hooks2, events: events2 } = makeHooks();
    const { Ctor: Ctor2, sockets: sockets2 } = createWsFactory((ws) => queueMicrotask(() => ws.open()));
    const rex2 = await connect(hooks2, { origin: 'http://localhost', WebSocket: Ctor2 });
    sockets2[0].serverClose(1001, 'keepalive timeout');
    assert.equal(events2.lost.length, 1);
    assert.match(events2.lost[0].message, /1001/);
    rex2.close();
  });

  it('fails closed when WebSocket compression is negotiated on /api/control or /api/data', async () => {
    const { hooks } = makeHooks();

    // Control path with permessage-deflate
    {
      const { Ctor, sockets } = createWsFactory((ws) => {
        ws.extensions = 'permessage-deflate; client_no_context_takeover';
        queueMicrotask(() => ws.open());
      });
      onFakeSend = null;
      await assert.rejects(
        connect(hooks, { origin: 'http://localhost', WebSocket: Ctor }),
        (err: unknown) => err instanceof RexError && err.fatal === true && /compression/i.test(err.message),
      );
      assert.equal(sockets[0].sent.length, 0, 'must not send hello over compressed control WS');
      assert.equal(sockets[0].readyState, 3);
    }

    // Data path with permessage-deflate
    {
      const { Ctor, sockets } = createWsFactory((ws) => {
        if (ws.url.endsWith('/api/data')) {
          ws.extensions = 'permessage-deflate';
        }
        queueMicrotask(() => ws.open());
      });
      onFakeSend = (ws, data) => {
        if (typeof data !== 'string') return;
        const msg = JSON.parse(data);
        if (msg.type === 'hello') {
          ws.receiveText(makeWelcome());
        } else if (msg.method === 'session.bootstrap') {
          ws.receiveText({ type: 'response', id: msg.id, seq: 0, payload: makeBootstrapPayload() });
        } else if (msg.method === 'data.connect') {
          ws.receiveText({
            type: 'response',
            id: msg.id,
            seq: 1,
            payload: { ticket: 'AAECAwQFBgcICQoLDA0ODw', expires_in_ms: 60000 },
          });
        }
      };

      const rex = await connect(hooks, { origin: 'http://localhost', WebSocket: Ctor });
      const t: Target = { hostId: 'host-1', sessionId: 'session:1', windowId: 'window:1', blockId: 'block:1' };
      await assert.rejects(
        rex.data(t, () => {}, () => {}),
        (err: unknown) => err instanceof RexError && err.fatal === true && /compression/i.test(err.message),
      );
      const dataWs = sockets[sockets.length - 1];
      assert.equal(dataWs.sent.length, 0, 'must not send ticket over compressed data WS');
      assert.equal(dataWs.readyState, 3);
      rex.close();
    }
  });
});

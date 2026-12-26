import { version as CLIENT_VERSION } from '../../package.json';

const CONTROL_PATH = '/api/control';
const CONTROL_SUBPROTOCOL = 'rex.control.v1';
const DATA_PATH = '/api/data';
const DATA_SUBPROTOCOL = 'rex.data.terminal.v1';
const TERMINAL_CREATOR = 'com.superlogical.terminal';
const API_REVISION = 31;
const MIN_SERVER_MESSAGE_BYTES = 65_536;
const FORMAT_MAX_BYTES = 32_768;
const BLOB_MAX_BYTES = 98_304;
const MAX_CONCURRENT_RPCS = 4;

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 5_000;
const DEFAULT_RPC_TIMEOUT_MS = 15_000;
const DEFAULT_TITLE_TIMEOUT_MS = 3_000;
const DEFAULT_DATA_RETRY_DELAY_MS = 150;

const DATA_OP_HELLO = 0x01;
const DATA_OP_WELCOME = 0x81;
const DATA_OP_REJECT = 0x82;
const DATA_WELCOME_BYTES = 32;
const DATA_REJECT_ALREADY_CONNECTED = 0x02;

const DATA_REJECT_REASONS: Record<number, string> = {
  0x01: 'Terminal data ticket rejected (expired, reused, or wrong user).',
  0x02: 'Terminal data stream is already open on this client.',
  0x03: 'Terminal data stream unavailable (terminal may have closed).',
  0x04: 'Server stream limit reached. Try again shortly.',
  0x05: 'Data stream handshake malformed or timed out.',
  0x06: 'Server failed to open terminal data stream.',
  0x07: 'Data stream subprotocol mismatch (expected rex.data.terminal.v1).',
};

const encoder = new TextEncoder();

export interface Grid {
  cols: number;
  rows: number;
}

export interface Target {
  hostId: string;
  sessionId: string;
  windowId: string;
  blockId: string;
}

export interface Item extends Target {
  sessionLabel: string;
  windowLabel: string;
  blockLabel: string;
  title: string;
}

export interface Size extends Grid {
  owner?: string | null;
}

export interface Stream {
  close(): void;
}

export class RexError extends Error {
  readonly fatal: boolean;
  readonly code?: string;
  readonly status?: number;

  constructor(message: string, fatal = false, code?: string, status?: number) {
    super(message);
    this.name = 'RexError';
    this.fatal = fatal;
    this.code = code;
    this.status = status;
  }
}

export interface Hooks {
  change: () => void;
  size: (blockId: string) => void;
  lost: (error: Error) => void;
}

export interface WebSocketLike {
  readonly readyState: number;
  readonly extensions?: string;
  binaryType: string;
  send(data: string | ArrayBuffer | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: any) => void): void;
  removeEventListener(type: string, listener: (event: any) => void): void;
}

export type WebSocketCtor = new (url: string, protocols?: string | string[]) => WebSocketLike;

export interface ConnectOptions {
  origin?: string;
  WebSocket?: WebSocketCtor;
  handshakeTimeoutMs?: number;
  rpcTimeoutMs?: number;
  titleTimeoutMs?: number;
  dataRetryDelayMs?: number;
}

export interface Rex {
  readonly hostId: string;
  readonly clientId: string;
  list(): Promise<Item[]>;
  attach(t: Target): Promise<void>;
  size(t: Target): Promise<Size>;
  data(t: Target, onDirty: () => void, onLoss: (error: Error) => void): Promise<Stream>;
  resize(t: Target, g: Grid): Promise<void>;
  take(t: Target): Promise<void>;
  release(t: Target): Promise<void>;
  write(t: Target, data: string): Promise<void>;
  paste(t: Target, text: string): Promise<void>;
  wheel(t: Target, deltaY: -1 | 1, x: number, y: number): Promise<void>;
  format(t: Target): Promise<{ content: string; id?: number; total?: number }>;
  blob(t: Target, id: number, offset: number): Promise<{ content: string; eof?: boolean }>;
  close(): void;
}

interface RawEvent {
  seq: number;
  type: string;
  payload: Record<string, any>;
}

interface RawResponse {
  id: string;
  seq: number;
  payload?: Record<string, any>;
  error?: { code: string; message: string; status: number };
}

interface ParsedBlock {
  sessionId: string;
  windowId: string;
  blockId: string;
  sessionLabel: string;
  windowLabel: string;
  blockLabel: string;
  inlineTitle: string;
}

interface ParsedView {
  sessionId: string;
  revision: number;
  label: string;
  blocks: ParsedBlock[];
}

interface PendingRpc {
  resolve: (resp: RawResponse) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

function shortId(id: string): string {
  const idx = id.indexOf(':');
  return (idx >= 0 ? id.slice(idx + 1) : id).slice(0, 8);
}

function blockKey(sessionId: string, blockId: string): string {
  return `${sessionId}\0${blockId}`;
}

function resolveWsOrigin(origin?: string): string {
  if (origin) return origin.replace(/^http:/, 'ws:').replace(/^https:/, 'wss:').replace(/\/+$/, '');
  const loc = (globalThis as { location?: { protocol?: string; host?: string } }).location;
  if (!loc?.host) {
    throw new RexError('Cannot determine WebSocket origin: provide ConnectOptions.origin outside a browser.', true);
  }
  return `${loc.protocol === 'https:' ? 'wss:' : 'ws:'}//${loc.host}`;
}

function decodeBase64Url16(ticket: string): Uint8Array {
  if (!ticket || !/^[A-Za-z0-9_-]+$/.test(ticket)) {
    throw new RexError('Server returned a malformed data ticket.', false);
  }
  const pad = (4 - (ticket.length % 4)) % 4;
  let raw: string;
  try {
    raw = atob(ticket.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat(pad));
  } catch {
    throw new RexError('Server returned an undecodable data ticket.', false);
  }
  if (raw.length !== 16) {
    throw new RexError(`Expected 16-byte data ticket, got ${raw.length} bytes.`, false);
  }
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function toBytes(data: unknown): Uint8Array | null {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

function checkNoCompression(ws: WebSocketLike, path: string): RexError | null {
  const ext = typeof ws.extensions === 'string' ? ws.extensions.trim() : '';
  if (ext && /deflate/i.test(ext)) {
    return new RexError(
      `WebSocket compression (${ext}) was negotiated on ${path}. Strip Sec-WebSocket-Extensions at the proxy.`,
      true,
    );
  }
  return null;
}

function closeSocket(ws: WebSocketLike, code = 1000, reason?: string): void {
  try {
    if (ws.readyState === 0 || ws.readyState === 1) ws.close(code, reason);
  } catch {
    // ignore teardown errors
  }
}

function classifyCloseError(code: number, reason: string, duringHandshake: boolean): RexError {
  const detail = reason ? `: ${reason}` : '';
  if (code === 1008) {
    if (reason.toLowerCase().includes('backlog')) {
      return new RexError(`Control event backlog exceeded${detail}. Reconnect to resync.`, false);
    }
    if (reason.toLowerCase().includes('revision')) {
      return new RexError(`Incompatible Rex API revision${detail}. Update rex-web or the Rex server.`, true);
    }
    return new RexError(`Server rejected control connection (1008${detail}). Check origin, auth, or server policy.`, true);
  }
  if (code === 1002 || code === 1003 || code === 1007) {
    return new RexError(`Control protocol error (${code}${detail}). Verify proxy subprotocol forwarding for ${CONTROL_SUBPROTOCOL}.`, true);
  }
  if (code === 1009) return new RexError(`Message exceeded server size limit (1009${detail}).`, false);
  if (duringHandshake) {
    return new RexError(
      `Control connection failed before welcome (code ${code}${detail}). Check authentication, origin policy, and WebSocket proxy.`,
      false,
    );
  }
  return new RexError(`Control connection lost (code ${code}${detail}).`, false);
}

function classifyRpcError(error: { code: string; message: string; status: number }): RexError {
  const fatal = error.status === 401 || error.status === 403 || error.code === 'revision_too_low';
  return new RexError(error.message || `Request failed (${error.code})`, fatal, error.code, error.status);
}

function parseView(raw: Record<string, any>): ParsedView {
  const sessionId = typeof raw.session_id === 'string' ? raw.session_id : '';
  const revision = typeof raw.revision === 'number' ? raw.revision : 0;
  const label = (typeof raw.label === 'string' && raw.label) || shortId(sessionId);
  const blocks: ParsedBlock[] = [];

  for (const win of Array.isArray(raw.windows) ? raw.windows : []) {
    const windowId = typeof win?.window_id === 'string' ? win.window_id : '';
    if (!windowId) continue;
    const windowLabel = (typeof win.label === 'string' && win.label) || shortId(windowId);

    for (const layer of Array.isArray(win.layers) ? win.layers : []) {
      for (const blk of Array.isArray(layer?.blocks) ? layer.blocks : []) {
        const creator = typeof blk?.creator_name === 'string' ? blk.creator_name : '';
        if (creator && creator !== TERMINAL_CREATOR) continue;
        const blockId = typeof blk?.block_id === 'string' ? blk.block_id : '';
        if (!blockId) continue;
        blocks.push({
          sessionId,
          windowId,
          blockId,
          sessionLabel: label,
          windowLabel,
          blockLabel: (typeof blk.label === 'string' ? blk.label.trim() : '') || shortId(blockId),
          inlineTitle: typeof blk.title === 'string' ? blk.title.trim() : '',
        });
      }
    }
  }

  return { sessionId, revision, label, blocks };
}

async function runBounded<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  if (items.length === 0) return;
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]);
  });
  await Promise.all(workers);
}

export async function connect(hooks: Hooks, options: ConnectOptions = {}): Promise<Rex> {
  const wsOrigin = resolveWsOrigin(options.origin);
  const WsCtor = options.WebSocket ?? (globalThis as { WebSocket?: WebSocketCtor }).WebSocket;
  if (!WsCtor) throw new RexError('WebSocket is not available in this runtime.', true);

  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
  const rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
  const titleTimeoutMs = options.titleTimeoutMs ?? DEFAULT_TITLE_TIMEOUT_MS;
  const dataRetryDelayMs = options.dataRetryDelayMs ?? DEFAULT_DATA_RETRY_DELAY_MS;

  const ws = new WsCtor(`${wsOrigin}${CONTROL_PATH}`, [CONTROL_SUBPROTOCOL]);

  let closed = false;
  let lostNotified = false;
  let welcomed = false;
  let bootstrapComplete = false;
  let maxMessageBytes = MIN_SERVER_MESSAGE_BYTES;
  let hostId = '';
  let clientId = '';
  let nextReqId = 0;

  const pending = new Map<string, PendingRpc>();
  const bufferedEvents: RawEvent[] = [];
  const activeStreams = new Set<() => void>();

  let sessionOrder: string[] = [];
  const sessionLabels = new Map<string, string>();
  const sessionViews = new Map<string, ParsedView>();
  const staleSessions = new Map<string, number>(); // sessionId -> highest revision seen (-1 = unconditional)
  const attachedSessions = new Set<string>();
  const blockTitles = new Map<string, string>();
  const titleVersions = new Map<string, number>();
  let changeQueued = false;
  let inFlightList: Promise<Item[]> | null = null;
  let listDirtyDuringFlight = false;

  const scheduleChange = () => {
    if (closed || changeQueued) return;
    changeQueued = true;
    queueMicrotask(() => {
      changeQueued = false;
      if (!closed) hooks.change();
    });
  };

  let resolveWelcome!: (msg: Record<string, any>) => void;
  let rejectWelcome!: (err: Error) => void;
  const welcomePromise = new Promise<Record<string, any>>((resolve, reject) => {
    resolveWelcome = resolve;
    rejectWelcome = reject;
  });

  const cleanupControl = () => {
    ws.removeEventListener('open', onOpen);
    ws.removeEventListener('message', onMessage);
    ws.removeEventListener('error', onError);
    ws.removeEventListener('close', onClose);
  };

  const failControl = (err: Error, notifyLost: boolean) => {
    const wasClosed = closed;
    closed = true;
    cleanupControl();
    for (const stop of [...activeStreams]) stop();
    activeStreams.clear();
    rejectWelcome(err);
    for (const rpc of pending.values()) {
      clearTimeout(rpc.timer);
      rpc.reject(err);
    }
    pending.clear();
    closeSocket(ws, 1000);
    if (!wasClosed && notifyLost && bootstrapComplete && !lostNotified) {
      lostNotified = true;
      hooks.lost(err);
    }
  };

  const abortInit = (message: string, fatal = true): never => {
    const err = new RexError(message, fatal);
    failControl(err, false);
    throw err;
  };

  const applyEvent = (ev: RawEvent, notify: boolean) => {
    const p = ev.payload;
    switch (ev.type) {
      case 'session_created': {
        const sid = typeof p.session?.session_id === 'string' ? p.session.session_id : '';
        if (!sid) return;
        if (!sessionOrder.includes(sid)) sessionOrder.push(sid);
        sessionLabels.set(sid, (typeof p.session?.label === 'string' && p.session.label) || shortId(sid));
        staleSessions.set(sid, -1);
        listDirtyDuringFlight = true;
        if (notify) scheduleChange();
        return;
      }
      case 'session_destroyed': {
        const sid = typeof p.session_id === 'string' ? p.session_id : '';
        if (!sid) return;
        sessionOrder = sessionOrder.filter((id) => id !== sid);
        sessionLabels.delete(sid);
        sessionViews.delete(sid);
        staleSessions.delete(sid);
        attachedSessions.delete(sid);
        for (const k of [...blockTitles.keys()]) {
          if (k.startsWith(`${sid}\0`)) blockTitles.delete(k);
        }
        listDirtyDuringFlight = true;
        if (notify) scheduleChange();
        return;
      }
      case 'session_moved': {
        const sid = typeof p.session_id === 'string' ? p.session_id : '';
        if (!sid) return;
        const beforeId = typeof p.before_session_id === 'string' ? p.before_session_id : '';
        sessionOrder = sessionOrder.filter((id) => id !== sid);
        const idx = beforeId ? sessionOrder.indexOf(beforeId) : -1;
        if (idx >= 0) sessionOrder.splice(idx, 0, sid);
        else sessionOrder.push(sid);
        if (notify) scheduleChange();
        return;
      }
      case 'event_dropped': {
        for (const sid of sessionOrder) staleSessions.set(sid, -1);
        listDirtyDuringFlight = true;
        if (notify) scheduleChange();
        return;
      }
      case 'session_event': {
        const sid = typeof p.session_id === 'string' ? p.session_id : '';
        const inner = p.event;
        if (!sid || typeof inner !== 'object' || inner === null) return;
        applySessionEvent(sid, String(inner.type ?? ''), inner.payload ?? {}, notify);
        return;
      }
    }
  };

  const applySessionEvent = (
    sessionId: string,
    eventType: string,
    p: Record<string, any>,
    notify: boolean,
  ) => {
    switch (eventType) {
      case 'session_view_changed': {
        const rev = typeof p.revision === 'number' ? p.revision : null;
        const curRev = sessionViews.get(sessionId)?.revision ?? -1;
        if (rev !== null && rev <= curRev) return;
        staleSessions.set(sessionId, rev !== null ? Math.max(staleSessions.get(sessionId) ?? -1, rev) : -1);
        if (!sessionOrder.includes(sessionId)) sessionOrder.push(sessionId);
        listDirtyDuringFlight = true;
        if (notify) scheduleChange();
        return;
      }
      case 'session_label_changed': {
        const label = typeof p.label === 'string' ? p.label : '';
        if (label) {
          sessionLabels.set(sessionId, label);
          const view = sessionViews.get(sessionId);
          if (view) {
            view.label = label;
            for (const b of view.blocks) b.sessionLabel = label;
          }
        }
        listDirtyDuringFlight = true;
        if (notify) scheduleChange();
        return;
      }
      case 'block_closed':
      case 'window_closed': {
        staleSessions.set(sessionId, -1);
        listDirtyDuringFlight = true;
        if (notify) scheduleChange();
        return;
      }
      case 'block_owner_changed': {
        if (notify && typeof p.block_id === 'string' && p.block_id) hooks.size(p.block_id);
        return;
      }
      case 'block_event': {
        if (p.creator_name !== TERMINAL_CREATOR || typeof p.block_id !== 'string' || !p.block_id) return;
        if (p.name === 'title_changed') {
          const key = blockKey(sessionId, p.block_id);
          titleVersions.set(key, (titleVersions.get(key) ?? 0) + 1);
          blockTitles.set(key, typeof p.payload?.title === 'string' ? p.payload.title.trim() : '');
          listDirtyDuringFlight = true;
          if (notify) scheduleChange();
        } else if (p.name === 'size_changed' && notify) {
          hooks.size(p.block_id);
        }
        return;
      }
    }
  };

  const sendHello = () => {
    if (closed) return;
    const compErr = checkNoCompression(ws, CONTROL_PATH);
    if (compErr) {
      failControl(compErr, true);
      return;
    }
    const hello = JSON.stringify({
      type: 'hello',
      api_revision: API_REVISION,
      api_min_revision: API_REVISION,
      client: { kind: 'app', platform: 'web', name: 'rex-web', version: CLIENT_VERSION },
    });
    if (encoder.encode(hello).byteLength >= 512) {
      failControl(new RexError('Internal error: hello message exceeds 512-byte wire limit.', true), true);
      return;
    }
    try {
      ws.send(hello);
    } catch (e) {
      failControl(new RexError(`Failed to send control hello: ${e instanceof Error ? e.message : String(e)}`, false), true);
    }
  };

  const onOpen = () => sendHello();

  const onMessage = (event: { data: unknown }) => {
    if (closed || typeof event.data !== 'string') return;
    let msg: Record<string, any>;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'welcome') {
      if (!welcomed) {
        welcomed = true;
        resolveWelcome(msg);
      }
    } else if (msg.type === 'response' && typeof msg.id === 'string') {
      const rpc = pending.get(msg.id);
      if (!rpc) return;
      pending.delete(msg.id);
      clearTimeout(rpc.timer);
      rpc.resolve({
        id: msg.id,
        seq: typeof msg.seq === 'number' ? msg.seq : 0,
        payload: msg.payload && typeof msg.payload === 'object' ? msg.payload : undefined,
        error: msg.error && typeof msg.error === 'object'
          ? {
              code: String(msg.error.code || 'internal'),
              message: String(msg.error.message || 'request failed'),
              status: typeof msg.error.status === 'number' ? msg.error.status : 500,
            }
          : undefined,
      });
    } else if (msg.type === 'event' && msg.payload && typeof msg.payload.type === 'string') {
      const ev: RawEvent = {
        seq: typeof msg.seq === 'number' ? msg.seq : 0,
        type: msg.payload.type,
        payload: msg.payload.payload && typeof msg.payload.payload === 'object' ? msg.payload.payload : {},
      };
      if (!bootstrapComplete) bufferedEvents.push(ev);
      else applyEvent(ev, true);
    }
  };

  const onError = () => {
    if (closed) return;
    if (ws.readyState === 3) {
      failControl(new RexError('Control WebSocket error. Check network connectivity, auth, and proxy configuration.', false), true);
    } else {
      closeSocket(ws);
    }
  };

  const onClose = (event: { code?: number; reason?: string }) => {
    if (closed) return;
    failControl(
      classifyCloseError(
        typeof event?.code === 'number' ? event.code : 1006,
        typeof event?.reason === 'string' ? event.reason : '',
        !welcomed,
      ),
      true,
    );
  };

  ws.addEventListener('open', onOpen);
  ws.addEventListener('message', onMessage);
  ws.addEventListener('error', onError);
  ws.addEventListener('close', onClose);
  if (ws.readyState === 1) sendHello();

  const callRpc = (
    method: string,
    payload?: Record<string, unknown>,
    timeoutMs = rpcTimeoutMs,
  ): Promise<RawResponse> => {
    if (closed) return Promise.reject(new RexError('Control connection is closed.', false));
    const id = String(++nextReqId);
    const text = JSON.stringify(payload !== undefined ? { type: 'request', id, method, payload } : { type: 'request', id, method });
    const byteLen = encoder.encode(text).byteLength;
    if (byteLen > maxMessageBytes) {
      return Promise.reject(
        new RexError(`Request ${method} exceeds server message limit (${byteLen} > ${maxMessageBytes} bytes).`, false, 'too_large', 413),
      );
    }

    return new Promise<RawResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new RexError(`Request ${method} timed out after ${timeoutMs}ms.`, false, 'timeout', 504));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try {
        ws.send(text);
      } catch (e) {
        clearTimeout(timer);
        pending.delete(id);
        reject(new RexError(`Failed to send ${method}: ${e instanceof Error ? e.message : String(e)}`, false));
      }
    });
  };

  const rpcPayload = async (
    method: string,
    payload?: Record<string, unknown>,
    timeoutMs = rpcTimeoutMs,
  ): Promise<Record<string, any>> => {
    const resp = await callRpc(method, payload, timeoutMs);
    if (resp.error) throw classifyRpcError(resp.error);
    return resp.payload ?? {};
  };

  // 1. Handshake & welcome validation
  let welcomeMsg: Record<string, any>;
  let welcomeTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    welcomeMsg = await Promise.race([
      welcomePromise,
      new Promise<never>((_, reject) => {
        welcomeTimer = setTimeout(
          () => reject(new RexError(`Control handshake timed out after ${handshakeTimeoutMs}ms waiting for server welcome.`, false)),
          handshakeTimeoutMs,
        );
      }),
    ]);
  } catch (err) {
    failControl(err instanceof Error ? err : new RexError(String(err), false), false);
    throw err;
  } finally {
    if (welcomeTimer !== undefined) clearTimeout(welcomeTimer);
  }

  if (welcomeMsg.protocol !== CONTROL_SUBPROTOCOL) {
    abortInit(`Unexpected control protocol "${welcomeMsg.protocol || '(missing)'}" (expected ${CONTROL_SUBPROTOCOL}).`);
  }
  if (welcomeMsg.api_revision !== API_REVISION) {
    abortInit(`Unsupported Rex API revision ${welcomeMsg.api_revision ?? 'missing'} (requires ${API_REVISION}). Update rex-web or the Rex server.`);
  }
  const negotiatedLimit = welcomeMsg.limits?.max_message_bytes;
  if (typeof negotiatedLimit !== 'number' || negotiatedLimit < MIN_SERVER_MESSAGE_BYTES) {
    abortInit(`Invalid server max_message_bytes (${negotiatedLimit ?? 'missing'}).`);
  }
  maxMessageBytes = negotiatedLimit;
  clientId = typeof welcomeMsg.client?.id === 'string' ? welcomeMsg.client.id : '';

  // 2. Bootstrap topology (event_scope: "session" per DESIGN.md)
  let bootResp: RawResponse;
  try {
    bootResp = await callRpc('session.bootstrap', { event_scope: 'session' });
    if (bootResp.error) throw classifyRpcError(bootResp.error);
  } catch (err) {
    failControl(err instanceof Error ? err : new RexError(String(err), false), false);
    throw err;
  }

  const boot = bootResp.payload ?? {};
  if (!clientId && typeof boot.client_id === 'string') clientId = boot.client_id;
  if (!clientId) abortInit('Server bootstrap response missing client_id.');

  const instanceId = typeof boot.server_status?.instance_id === 'string' ? boot.server_status.instance_id : '';
  if (!instanceId) abortInit('Server bootstrap response missing server_status.instance_id.');
  hostId = (typeof boot.server_status?.host_id === 'string' && boot.server_status.host_id) || instanceId;

  for (const s of Array.isArray(boot.attach_all?.sessions) ? boot.attach_all.sessions : []) {
    const sid = typeof s?.session_id === 'string' ? s.session_id : '';
    if (!sid) continue;
    sessionOrder.push(sid);
    sessionLabels.set(sid, (typeof s.label === 'string' && s.label) || shortId(sid));
    staleSessions.set(sid, -1);
  }

  if (boot.selected_session?.view && typeof boot.selected_session.view === 'object') {
    const view = parseView(boot.selected_session.view);
    if (view.sessionId) {
      sessionViews.set(view.sessionId, view);
      staleSessions.delete(view.sessionId);
      attachedSessions.add(view.sessionId);
      if (!sessionOrder.includes(view.sessionId)) sessionOrder.push(view.sessionId);
      sessionLabels.set(view.sessionId, view.label);
    }
  }

  // Reconcile events buffered before bootstrap using seq
  bootstrapComplete = true;
  for (const ev of bufferedEvents) {
    if (ev.seq > bootResp.seq) applyEvent(ev, false);
  }
  bufferedEvents.length = 0;

  const checkTarget = (t: Target) => {
    if (t.hostId && hostId && t.hostId !== hostId) {
      throw new RexError(`Target belongs to a different host (${t.hostId} !== ${hostId}).`, false);
    }
  };

  const termRpc = (t: Target, method: string, args?: Record<string, unknown>, timeoutMs = rpcTimeoutMs) => {
    checkTarget(t);
    const payload: Record<string, unknown> = { session_id: t.sessionId, block_id: t.blockId };
    if (args !== undefined) payload.args = args;
    return rpcPayload(`${TERMINAL_CREATOR}.${method}`, payload, timeoutMs);
  };

  const applyViewIfNewer = (view: ParsedView) => {
    const existing = sessionViews.get(view.sessionId);
    if (!existing || view.revision >= existing.revision) {
      sessionViews.set(view.sessionId, view);
      sessionLabels.set(view.sessionId, view.label);
      const pendingRev = staleSessions.get(view.sessionId);
      if (pendingRev !== undefined && pendingRev <= view.revision) staleSessions.delete(view.sessionId);
    }
  };

  const openDataOnce = (
    ticketBytes: Uint8Array,
    onDirty: () => void,
    onLoss: (error: Error) => void,
  ): Promise<Stream> =>
    new Promise<Stream>((resolve, reject) => {
      if (closed) {
        reject(new RexError('Control connection is closed.', false));
        return;
      }

      const dws = new WsCtor(`${wsOrigin}${DATA_PATH}`, [DATA_SUBPROTOCOL]);
      dws.binaryType = 'arraybuffer';
      let streamClosed = false;
      let streamWelcomed = false;
      let lossNotified = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const cleanupData = () => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        dws.removeEventListener('open', onDataOpen);
        dws.removeEventListener('message', onDataMessage);
        dws.removeEventListener('error', onDataError);
        dws.removeEventListener('close', onDataClose);
      };

      const stopSilent = () => {
        if (streamClosed) return;
        streamClosed = true;
        activeStreams.delete(stopSilent);
        cleanupData();
        closeSocket(dws, 1000, 'client closed');
      };

      const failData = (err: Error) => {
        if (streamClosed) return;
        streamClosed = true;
        activeStreams.delete(stopSilent);
        cleanupData();
        closeSocket(dws, 1000);
        if (!streamWelcomed) reject(err);
        else if (!lossNotified) {
          lossNotified = true;
          onLoss(err);
        }
      };

      const sendDataHello = () => {
        if (streamClosed) return;
        const compErr = checkNoCompression(dws, DATA_PATH);
        if (compErr) {
          failData(compErr);
          return;
        }
        const hello = new Uint8Array(1 + ticketBytes.length);
        hello[0] = DATA_OP_HELLO;
        hello.set(ticketBytes, 1);
        try {
          dws.send(hello);
        } catch (e) {
          failData(new RexError(`Failed to send data HELLO: ${e instanceof Error ? e.message : String(e)}`, false));
        }
      };

      const onDataOpen = () => sendDataHello();

      const onDataMessage = (event: { data: unknown }) => {
        if (streamClosed) return;
        const bytes = toBytes(event.data);
        if (!bytes || bytes.length === 0) return;
        if (!streamWelcomed) {
          if (bytes.length === DATA_WELCOME_BYTES && bytes[0] === DATA_OP_WELCOME) {
            streamWelcomed = true;
            if (timer !== undefined) {
              clearTimeout(timer);
              timer = undefined;
            }
            resolve({ close: stopSilent });
          } else if (bytes.length >= 2 && bytes[0] === DATA_OP_REJECT) {
            const code = bytes[1];
            const msg = DATA_REJECT_REASONS[code] ?? `Data stream handshake rejected (code 0x${code.toString(16).padStart(2, '0')}).`;
            failData(new RexError(msg, code === 0x07, `data_reject_${code.toString(16).padStart(2, '0')}`, code));
          } else {
            failData(new RexError(`Malformed data handshake frame (${bytes.length} bytes).`, false));
          }
          return;
        }
        onDirty();
      };

      const onDataError = () => {
        if (streamClosed) return;
        if (dws.readyState === 3) failData(new RexError('Terminal data WebSocket error.', false));
        else closeSocket(dws);
      };

      const onDataClose = (event: { code?: number; reason?: string }) => {
        if (streamClosed) return;
        const code = typeof event?.code === 'number' ? event.code : 1006;
        const detail = typeof event?.reason === 'string' && event.reason ? `: ${event.reason}` : '';
        failData(
          new RexError(
            streamWelcomed
              ? `Terminal data stream closed (${code}${detail}).`
              : `Terminal data connection closed before welcome (${code}${detail}).`,
            false,
          ),
        );
      };

      activeStreams.add(stopSilent);
      dws.addEventListener('open', onDataOpen);
      dws.addEventListener('message', onDataMessage);
      dws.addEventListener('error', onDataError);
      dws.addEventListener('close', onDataClose);
      timer = setTimeout(
        () => failData(new RexError(`Terminal data handshake timed out after ${handshakeTimeoutMs}ms.`, false, 'timeout')),
        handshakeTimeoutMs,
      );
      if (dws.readyState === 1) sendDataHello();
    });

  return {
    get hostId() {
      return hostId;
    },
    get clientId() {
      return clientId;
    },

    async list(): Promise<Item[]> {
      if (closed) throw new RexError('Control connection is closed.', false);
      if (inFlightList) return inFlightList;

      const run = async (): Promise<Item[]> => {
        do {
          listDirtyDuringFlight = false;
          const toRefresh = sessionOrder.filter((sid) => !sessionViews.has(sid) || staleSessions.has(sid));
          await runBounded(toRefresh, MAX_CONCURRENT_RPCS, async (sid) => {
            if (closed) return;
            try {
              const view = parseView(await rpcPayload('session.view', { session_id: sid }));
              if (view.sessionId) applyViewIfNewer(view);
            } catch (err) {
              if (err instanceof RexError && err.code === 'session_not_found') {
                sessionOrder = sessionOrder.filter((id) => id !== sid);
                sessionViews.delete(sid);
                staleSessions.delete(sid);
                attachedSessions.delete(sid);
              }
            }
          });
        } while (!closed && listDirtyDuringFlight && sessionOrder.some((sid) => !sessionViews.has(sid) || staleSessions.has(sid)));

        if (closed) throw new RexError('Control connection is closed.', false);

        const blocks: ParsedBlock[] = [];
        const liveKeys = new Set<string>();
        for (const sid of sessionOrder) {
          const view = sessionViews.get(sid);
          if (!view) continue;
          for (const blk of view.blocks) {
            blocks.push(blk);
            liveKeys.add(blockKey(blk.sessionId, blk.blockId));
          }
        }

        for (const key of [...blockTitles.keys()]) {
          if (!liveKeys.has(key)) {
            blockTitles.delete(key);
            titleVersions.delete(key);
          }
        }

        // Attached sessions push title_changed; unattached sessions refresh titles on list().
        const toFetch = blocks.filter((b) => {
          if (!attachedSessions.has(b.sessionId)) return true;
          return !b.inlineTitle && !blockTitles.has(blockKey(b.sessionId, b.blockId));
        });
        await runBounded(toFetch, MAX_CONCURRENT_RPCS, async (blk) => {
          if (closed) return;
          const key = blockKey(blk.sessionId, blk.blockId);
          const startVer = titleVersions.get(key) ?? 0;
          try {
            const res = await rpcPayload(
              `${TERMINAL_CREATOR}.title`,
              { session_id: blk.sessionId, block_id: blk.blockId },
              titleTimeoutMs,
            );
            if ((titleVersions.get(key) ?? 0) === startVer) {
              blockTitles.set(key, typeof res.title === 'string' ? res.title.trim() : '');
            }
          } catch {
            // Keep prior/empty title if one block fails or times out.
          }
        });

        return blocks.map((blk) => ({
          hostId,
          sessionId: blk.sessionId,
          windowId: blk.windowId,
          blockId: blk.blockId,
          sessionLabel: sessionLabels.get(blk.sessionId) ?? blk.sessionLabel,
          windowLabel: blk.windowLabel,
          blockLabel: blk.blockLabel,
          title: blockTitles.get(blockKey(blk.sessionId, blk.blockId)) ?? blk.inlineTitle ?? '',
        }));
      };

      inFlightList = run().finally(() => {
        inFlightList = null;
      });
      return inFlightList;
    },

    async attach(t: Target): Promise<void> {
      checkTarget(t);
      if (attachedSessions.has(t.sessionId)) return;
      const res = await rpcPayload('session.attach', { session_id: t.sessionId });
      attachedSessions.add(t.sessionId);
      if (res.view && typeof res.view === 'object') {
        const view = parseView(res.view);
        if (view.sessionId) applyViewIfNewer(view);
      }
    },

    async size(t: Target): Promise<Size> {
      const res = await termRpc(t, 'size');
      if (typeof res.columns !== 'number' || typeof res.rows !== 'number' || res.columns < 1 || res.rows < 1) {
        throw new RexError('Server returned invalid terminal dimensions.', false);
      }
      return { cols: res.columns, rows: res.rows, owner: typeof res.owner === 'string' ? res.owner : null };
    },

    async data(t: Target, onDirty: () => void, onLoss: (error: Error) => void): Promise<Stream> {
      checkTarget(t);
      for (let attempt = 1; attempt <= 2; attempt++) {
        const res = await rpcPayload('data.connect', {
          session_id: t.sessionId,
          block_id: t.blockId,
          data_ref_id: 'terminal',
          subprotocol: DATA_SUBPROTOCOL,
        });
        const ticketBytes = decodeBase64Url16(typeof res.ticket === 'string' ? res.ticket : '');
        try {
          return await openDataOnce(ticketBytes, onDirty, onLoss);
        } catch (err) {
          if (attempt === 1 && err instanceof RexError && err.status === DATA_REJECT_ALREADY_CONNECTED && err.code === 'data_reject_02' && !closed) {
            await new Promise((r) => setTimeout(r, dataRetryDelayMs));
            continue;
          }
          throw err;
        }
      }
      throw new RexError('Failed to open terminal data stream.', false);
    },

    async resize(t: Target, g: Grid): Promise<void> {
      const cols = Math.floor(g.cols);
      const rows = Math.floor(g.rows);
      if (!Number.isFinite(cols) || !Number.isFinite(rows) || cols < 1 || cols > 65535 || rows < 1 || rows > 65535) {
        throw new RexError(`Invalid terminal resize dimensions: ${g.cols}x${g.rows}.`, false);
      }
      await termRpc(t, 'resize', { columns: cols, rows });
    },

    async take(t: Target): Promise<void> {
      checkTarget(t);
      const res = await rpcPayload('session.own_block', {
        session_id: t.sessionId,
        block_ids: [t.blockId],
        mode: 'take',
      });
      const confirmed =
        Array.isArray(res.blocks) &&
        res.blocks.some((row: any) => row?.block_id === t.blockId && row?.owner === clientId);
      if (!confirmed) {
        throw new RexError(`Server did not confirm ownership of block ${shortId(t.blockId)}.`, false);
      }
    },

    async release(t: Target): Promise<void> {
      checkTarget(t);
      await rpcPayload('session.disown_block', {
        session_id: t.sessionId,
        block_ids: [t.blockId],
      });
    },

    async write(t: Target, data: string): Promise<void> {
      await termRpc(t, 'write', { data });
    },

    async paste(t: Target, text: string): Promise<void> {
      checkTarget(t);
      await rpcPayload('block.event', {
        session_id: t.sessionId,
        block_id: t.blockId,
        event: { type: 'paste', payload: { text } },
      });
    },

    async wheel(t: Target, deltaY: -1 | 1, x: number, y: number): Promise<void> {
      checkTarget(t);
      await rpcPayload('block.event', {
        session_id: t.sessionId,
        block_id: t.blockId,
        event: {
          type: 'wheel',
          payload: {
            delta_y: deltaY,
            x: Math.max(0, Math.floor(x)),
            y: Math.max(0, Math.floor(y)),
          },
        },
      });
    },

    async format(t: Target): Promise<{ content: string; id?: number; total?: number }> {
      const maxBytes = Math.min(FORMAT_MAX_BYTES, Math.max(1024, maxMessageBytes - 4096));
      const res = await termRpc(t, 'format', {
        format: 'vt',
        trim: false,
        unwrap: false,
        extra_cursor: true,
        extra_modes: true,
        max_bytes: maxBytes,
      });
      const out: { content: string; id?: number; total?: number } = {
        content: typeof res.content === 'string' ? res.content : '',
      };
      if (typeof res.id === 'number' && res.id > 0) out.id = res.id;
      if (typeof res.total === 'number' && res.total >= 0) out.total = res.total;
      return out;
    },

    async blob(t: Target, id: number, offset: number): Promise<{ content: string; eof?: boolean }> {
      const maxBytes = Math.min(BLOB_MAX_BYTES, Math.max(1024, maxMessageBytes - 4096));
      const res = await termRpc(t, 'blob_read', { id, offset, max_bytes: maxBytes });
      const out: { content: string; eof?: boolean } = {
        content: typeof res.data === 'string' ? res.data : '',
      };
      if (typeof res.eof === 'boolean') out.eof = res.eof;
      return out;
    },

    close(): void {
      failControl(new RexError('Connection closed by client.', false), false);
    },
  };
}

# Rex Web — Design

This design document is part of Rex Web and is licensed under [GPL-3.0-only](./LICENSE).

## Scope and architecture

Rex Web is a static **Svelte 5 + TypeScript** single-page client built with Vite and scoped CSS for attaching to an already-running Rex terminal from a mobile browser and returning to a desktop client without restarting or breaking terminal dimensions.

- **No terminal emulator dependency:** No `@xterm/xterm`, Canvas, or WASM; screens are decoded into styled runs and rendered directly as native Svelte DOM rows via `$state.raw` snapshots and row memoization.
- **Build-time tooling only:** No SvelteKit, SSR, custom backend, protocol translator, UI library, database, CDN, service worker, or telemetry.
- **Transport boundary:** `Browser → same-origin reverse proxy (HTTPS/WSS + auth) → Rex API (revision 31)`. The proxy serves `dist/` at `/` and forwards only `/api/control` and `/api/data` with `Sec-WebSocket-Extensions` stripped and exact `Host`/`Origin` validation (see [SECURITY.md](./SECURITY.md)).

## Code boundaries

Small typed interfaces decouple protocol, session state, rendering, and UI components:

| Module | Responsibility |
|---|---|
| `src/App.svelte`, `src/SessionPicker.svelte` | Top-level view switching, connection status, fullscreen toggle, menu (`Font size`, `Paste`, `Disconnect`/`Reconnect`), and explicit terminal selection |
| `src/Grid.svelte` | Native Svelte terminal grid (`.rex-grid`, `.rex-row`, `.rex-cursor`), shared monospace cell measurement (`measureProbeCell`), wide-glyph alignment, and row-memoized DOM updates |
| `src/Terminal.svelte`, `src/Composer.svelte`, `src/KeyBar.svelte` | Scroll viewport, floating `.trackpoint` overlay and time-based rAF scroll loop, `decodeSnapshot` integration, bottom-follow/history preservation, Compose bar, Direct hidden-textarea/IME input, KeyBar, and alternate-screen wheel dispatch |
| `src/lib/input.ts` | Pure input mapping for Compose and Direct modes, modifier application, single-char extraction, and selection insertion |
| `src/lib/snapshot.ts` | `decodeSnapshot(frame)` — parses untrimmed VT snapshots into styled runs, alternate-screen state, and cursor coordinates with safe generated CSS only |
| `src/lib/touch-scroll.ts` | Pure floating TrackPoint state machine, nonlinear speed/rate curves, `pointToCell`, and scroll-preservation helpers |
| `src/lib/rex.ts` | Typed Rex API 31 control RPCs, event handling, data ticket decoding, and binary data handshake |
| `src/lib/session.ts` | Connection lifecycle, target identity, ordered input queue, alternate-screen wheel pipelining, ownership, and handback |
| `src/lib/screen.ts` | Authoritative screen capture, bounded tail recovery, redraw pacing, and serialized renderer completion |

## Interaction and input invariants

- **Scrolling vs. typing:** Tapping focuses input; TrackPoint scrolling, panning, pinch-zoom, and text selection never summon the keyboard.
- **Floating TrackPoint:** Anchored at `touchstart` with a center dead zone, nonlinear precision-to-fast response curves, and immediate stop on release/cancel (no momentum or queued backlog). In primary screen it drives the viewport scroller via time-based `requestAnimationFrame` while preserving bottom-follow and history reading position across passive output and scrollback trims; in alternate screen it forwards ordered `block.event` wheel events from the gesture origin cell (dropping saturated ticks rather than queuing post-release backlog) and yields to local panning on oversized non-fit grids. Explicit user input returns primary scroll to the live bottom; passive frames, focus, resize, and wheel do not.
- **Compose vs. Direct:** Compose keeps per-terminal drafts in memory (preserved across `Compose`/`Direct` toggles on the same terminal, never persisted or transferred across targets); editing a draft sends no terminal input until submitted (`session.submit`: paste + CR, 60 KiB JSON-encoded cap, cleared only on acceptance; IME confirmation never submits). Direct routes live per-keystroke input through a hidden `<textarea>` without local echo.
- **Untrusted content:** Titles and terminal output render exclusively as Svelte text nodes and safe generated CSS. No terminal-generated responses are piped back to the shell; clipboard writes, navigation, and automatic link opening are not executed.

## Wire contract (Rex API revision 31)

1. **Control handshake:** Open `/api/control` (`rex.control.v1`), abort if deflate compression was negotiated, send the JSON `hello` (API revision `31`, < 512 bytes) within 5 s, and validate `welcome`, revision, and negotiated message limit.
2. **Discovery:** Call `session.bootstrap` (`event_scope: "session"`) and `session.view` for remaining sessions/windows/blocks, filtering to `com.superlogical.terminal`. Resolve `terminal.title` with bounded concurrency and refresh on `title_changed` or view updates.
3. **Data stream:** On selection, ensure explicit attachment (`session.attach`), query `terminal.size`, and request a single-use 16-byte ticket via `data.connect` (`data_ref_id: "terminal"`, `subprotocol: "rex.data.terminal.v1"`). Open `/api/data` in binary mode with that subprotocol and send `0x01` + the 16 decoded ticket bytes within 5 s, requiring a 32-byte `0x81` welcome. Allow one delayed retry with a fresh ticket on `0x82 0x02` during rapid switches; surface all other failures.
4. **Readiness:** Start the data invalidation listener **before** the initial screen capture. Enable input only when the selected target, active data stream, and rendered screen all match.

## Rendering: sealed VT snapshots

`/api/data` streams a binary Ghostty snapshot (`GHOSTSNP`) followed by live bytes, whereas `terminal.format` has no stream byte offset. Merging both risks duplicated or dropped output, so post-welcome `/api/data` traffic is used strictly as an **invalidation signal** to fetch authoritative `terminal.format` snapshots (`format: "vt"`, `trim: false`, `unwrap: false`, `extra_cursor: true`, `extra_modes: true`, bounded by `max_bytes`). Dimensions are requeried on `size_changed`.

- **Pacing and serialization:** One capture in flight plus a dirty flag; passive refreshes pace at 100 ms start-to-start and interactive typing at 20 ms start-to-start (no idle polling). Render completion is serialized (`await tick()`), retaining at most one newer pending frame.
- **Truncated tail recovery:** Truncated `terminal.format` responses begin with the oldest bytes. Using the returned blob ID and `terminal.blob_read`, the client fetches a bounded recent tail (starting at 48 KiB, doubling within budget to recover at least `rows` clean lines), preserving leading mode prefixes from the first chunk and handling UTF-8 byte offsets and leading `U+FFFD` boundaries. Incomplete or stale screens are never marked writable.

## Ownership, input ordering, and recovery

- **Target gating:** Input writes/pastes/wheel events, screen captures/renders, and target-scoped async responses are routed and gated by `(hostId, sessionId, windowId, blockId)` plus connection and selection generations—never by list index or title—so stale work is dropped across rapid switches (including A → B → A).
- **Sizing and non-fighting handback:** Measure usable pixels via `measureProbeCell`, debounce layout changes, and suppress transient unusable grids. On explicit selection or **Fit**, await `terminal.resize` then `session.own_block` (`block_ids: [block_id]`, `mode: "take"`), confirming the returned owner matches this client and block. Only resize while fitting; if another client reclaims ownership, yield immediately and never auto-fight. On switch or deselect, call `session.disown_block`; if release is uncertain, close the connection.
- **Input ordering:** `terminal.write` runs one acknowledged request at a time, coalescing queued printable characters while in flight. Paste uses `block.event` (`type: "paste"`). Contiguous alternate-screen `wheel` events pipeline up to 8 in-flight RPCs with a bounded backlog and strict ordering barriers around writes and pastes. On ambiguous delivery, warn and **never replay**.
- **Lifecycle and reconnect:** On `visibilitychange` (`hidden`) or `pagehide`, stop accepting input, release ownership best-effort, and close both sockets. On return (`visible`/`pageshow`), reconnect with fresh sockets and restore the same verified target **passively** (without claiming ownership), never substituting another target. Back off boundedly on transient errors; stop on fatal/auth/revision errors.

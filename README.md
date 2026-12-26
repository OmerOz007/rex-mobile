# Rex Web

An unofficial, static mobile web client for Rex. Open a private URL on a phone, attach to an already-running terminal over same-origin WebSockets, keep typing into the same process, and return to your desktop without restarting the shell.

| Compose a command | Scroll through history | On a phone |
| :---: | :---: | :---: |
| <img src="assets/regular.png" alt="Terminal with npm run build drafted in Compose" height="440"> | <img src="assets/scrolling.png" alt="Floating red TrackPoint pulled upward to scroll through earlier output" height="440"> | <img src="assets/real-ss.jpeg" alt="Rex Web on a phone with the floating keyboard open" height="440"> |

Built with Svelte 5 and TypeScript (no custom backend, no `@xterm/xterm`/Canvas/WASM, no service worker, no app-managed browser storage).

## Requirements

- **Node.js** (`^20.19.0 || ^22.12.0 || >=24.0.0`; recommended: Node `22.12+` in `22.x` or Node `24`) and **`npm`** (build/test only)
- A **Rex** server that accepts **API revision `31`** (`rex.control.v1`, `rex.data.terminal.v1`) with an existing session and terminal (tested against Rex `1.0.1`)
- A **same-origin reverse proxy** serving `dist/` at `/` and forwarding `/api/control` and `/api/data`

## Quick start

```bash
npm ci
npm run check
npm test
npm run build
```

Serve `dist/` at the web root (`/`) behind a same-origin reverse proxy forwarding `/api/control` and `/api/data` to Rex.

## Serving safely

> **Shell-equivalent access:** Reachability to `/api/control` and `/api/data` grants shell-equivalent control over the host's Rex sessions, including API methods this UI does not expose. Never expose Rex Web or these endpoints unauthenticated on a LAN, VPN, or public network. See [SECURITY.md](./SECURITY.md).

### Reverse-proxy requirements

1. **Web root (`/`):** `dist/index.html` loads root-absolute `/assets/...` bundles and relative `./manifest.json`, `./icon-192.png`, and `./icon-512.png`, so serve `dist/` at `/`.
2. **Exact WebSocket paths only:** Forward only `/api/control` (`rex.control.v1`) and `/api/data` (`rex.data.terminal.v1`) on the same origin; reject other requests on those paths.
3. **Strip WebSocket compression:** Remove `Sec-WebSocket-Extensions` on both paths. Rex requires uncompressed streams, and Rex Web aborts if `permessage-deflate` is negotiated.
4. **Validate `Host` and `Origin`:** Require exact `Host` (including port), exact `Origin`, `GET`, and WebSocket `Upgrade` before forwarding, and preserve `Host` upstream.
5. **Authenticate both WebSocket endpoints:** Beyond loopback, terminate HTTPS/WSS and enforce authentication on `/`, `/api/control`, and `/api/data` (e.g., `Secure`, `HttpOnly`, `SameSite` session cookies from an authenticating proxy or mTLS). Browsers cannot send custom auth headers on `new WebSocket(...)`; never put secrets in URLs or browser storage.

### Local loopback-only example (Caddy)

For **local testing on the same machine only** (`127.0.0.1`, no network exposure, no TLS, no auth; syntax validated with Caddy `v2.11.9`). Do not use this config on any network interface.

```caddyfile
http://127.0.0.1:8080 {
	bind 127.0.0.1

	@rex_api path /api/control /api/data
	@rex_ws {
		method GET
		expression {http.request.hostport} == '127.0.0.1:8080'
		header Origin http://127.0.0.1:8080
		header Connection *Upgrade*
		header Upgrade websocket
	}

	handle @rex_api {
		handle @rex_ws {
			reverse_proxy unix//path/to/rex.sock {
				header_up -Sec-WebSocket-Extensions
			}
		}
		handle {
			respond 403
		}
	}

	handle {
		root * /path/to/rex-web/dist
		file_server
	}
}
```

Replace both absolute path placeholders (`/path/to/rex.sock` and `/path/to/rex-web/dist`) with your local paths (or replace `unix//path/to/rex.sock` with a loopback TCP address if Rex listens on TCP), then run `caddy run --config ./Caddyfile` and open `http://127.0.0.1:8080`.

## Controls

- **Session picker:** Groups existing terminals by session (title first, window/block labels below, duplicate disambiguation), with **Refresh** / **Reconnect** and **Fullscreen**. Never spawns shells automatically.
- **Terminal header:** Back (`←`), status dot and title, **Fit** (shown online when not controlling terminal size), **Fullscreen**, and **Menu** (`⋮`: **Font size** `10px–24px`, **Paste**, **Disconnect** / **Reconnect**).
- **Viewport:** Tap to focus input; touch-drag up/down for floating TrackPoint scrolling (primary scrollback or alternate-screen wheel, center dead zone, instant stop on release); native selection, pan, pinch-zoom, and desktop wheel work normally.
- **Input and key bar:** Defaults to **Compose** (local textarea + **Send**, `Enter` submits paste + CR, `Shift+Enter` newline, 60 KiB JSON-encoded cap, in-memory draft per terminal). Single-tap **Direct** switches to live per-keystroke input without local echo (passwords/TUIs). Accessory keys: `Compose`/`Direct`, `Esc`, `Tab`, sticky `Ctrl`/`Alt`, arrows, `Enter`, keyboard toggle.

## Commands

| Command | Purpose |
|---|---|
| `npm run dev` | Vite dev server (**does not proxy `/api/control` or `/api/data`**; `vite.config.ts` has no proxy) |
| `npm run build` | Production static build into `dist/` |
| `npm run preview` | Static preview of `dist/` (**no API proxy**) |
| `npm run check` | `svelte-check --tsconfig ./tsconfig.json && tsc --noEmit` |
| `npm test` | Unit tests (`tsx --test tests/*.test.ts`) |
| `npm run release` | Linux (GNU `tar`, `gzip`, `sha256sum`): builds `release/rex-web-<version>-source.tar.gz` (`rex-web-<version>/` root), `release/rex-web-<version>-static.tar.gz` (web root including `THIRD-PARTY-NOTICES.md`), and `release/SHA256SUMS` (`cd release && sha256sum -c SHA256SUMS`) |

## Limitations and verification

- Requires a Rex server that accepts API revision `31`; connects only to existing terminals (one origin, one visible terminal at a time; no shell creation or persistence).
- `npm test` covers unit tests (`input`, `release`, `rex`, `screen`, `session`, `snapshot`, `touch-scroll`). Isolated browser checks used Chromium with mobile emulation against a disposable local Rex server, not all browsers. Physical-device acceptance with a competing desktop client is separate.

## Contributing

Run `npm run check`, `npm test`, and `npm run build` before submitting changes. See [DESIGN.md](./DESIGN.md) for architecture and [SECURITY.md](./SECURITY.md) for security policy.

## License

Rex Web, including its source code and design documentation, is licensed under the [GNU General Public License, version 3 only](./LICENSE) (`GPL-3.0-only`). Third-party components retain their own licenses; see `THIRD-PARTY-NOTICES.md` in the static release.

If you distribute the built client, including by serving its JavaScript to others, provide recipients with the corresponding source under the GPL. For a web release, offer the matching source archive from `npm run release` alongside the static build at no additional charge.

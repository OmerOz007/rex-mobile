# Security Policy

## Threat model

Rex Web is a static browser client that speaks Rex API revision 31 directly over `/api/control` and `/api/data`. It has no backend; your reverse proxy is the security boundary.

**Access to `/api/control` and `/api/data` is shell-equivalent.** Any caller reaching those WebSocket endpoints can send arbitrary input, paste text, resize or claim terminals, and invoke Rex API methods that this UI does not expose.

## Deployment security requirements

Any deployment reachable beyond `127.0.0.1` must enforce all of the following at the reverse proxy:

1. **Use HTTPS and WSS:** Terminate TLS so cookies, terminal output, and keystrokes are encrypted in transit. Do not expose unencrypted `http://`/`ws://` on shared, LAN, or public networks.
2. **Authenticate both WebSocket endpoints:** Protect `/`, `/api/control`, and `/api/data`—not just the static HTML. Because browsers cannot attach custom authorization headers to `new WebSocket(...)`, use a browser-compatible mechanism such as `Secure`, `HttpOnly`, `SameSite` session cookies from an authenticating reverse proxy, mutual TLS, or an authenticated private tunnel. Never pass credentials or tokens in query strings, URL fragments, or browser storage.
3. **Allow only exact WebSocket paths:** Forward only `/api/control` (`rex.control.v1`) and `/api/data` (`rex.data.terminal.v1`) for `GET` WebSocket upgrades; reject all other requests on those paths and do not wildcard-proxy unrelated Rex endpoints.
4. **Enforce exact `Host` and `Origin` checks:** Validate exact `Host` (including port) and browser `Origin` against an allowlist before forwarding, and preserve `Host` upstream. Reject missing or mismatched `Origin` headers (e.g., `403`) to prevent Cross-Site WebSocket Hijacking (CSWSH) and DNS rebinding.
5. **Strip WebSocket compression:** Remove `Sec-WebSocket-Extensions` on `/api/control` and `/api/data` upgrades so `permessage-deflate` is not negotiated. Rex requires uncompressed frames, and the client rejects connections where deflate compression is active.
6. **No public unauthenticated exposure:** Do not expose an unauthenticated Rex Web instance on the public internet.

## Client-side security invariants

- **Untrusted terminal data:** Terminal titles, labels, and screen contents are rendered exclusively via Svelte text nodes and safe generated CSS (no `{@html}` or `innerHTML` injection).
- **No terminal-driven side effects:** Terminal-generated escape responses are never piped back to the shell. Terminal-driven clipboard writes, navigation, and automatic link opening are not executed.
- **In-memory state only (no app-managed persistence):** Terminal output, Compose drafts, single-use data tickets, and session state are held in memory only—never written to `localStorage`, `sessionStorage`, or IndexedDB.
- **Single-use tickets and target-gated input/rendering:** Data stream handshakes use single-use 16-byte tickets. Input writes/pastes/wheel events and screen renders are gated by `(hostId, sessionId, windowId, blockId)` plus connection and selection generations.
- **No silent input replay:** On ambiguous delivery of an in-flight write or paste, the client warns the user and never replays the input automatically.
- **Background teardown:** On `visibilitychange` (`hidden`) and `pagehide`, the client stops accepting input, releases block ownership best-effort, and closes both WebSockets.

## Reporting a vulnerability

Do not post exploit details, credentials, or sensitive terminal logs in public issues or discussions. Report security issues privately through the repository's private vulnerability reporting channel or direct maintainer contact.

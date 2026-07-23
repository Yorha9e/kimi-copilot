# moa-card (widget/)

Tauri v2 floating desktop card for moamcp debates, with a live agent-status
side panel (omkc-status preferred, kap-server WS fallback). Single frameless
always-on-top window (380×560, top-right of the screen), tray icon with
Show/Hide + Quit, single-instance (a second launch focuses the existing
window).

## Architecture

Two data sources, rendered side by side in one card:

- **moamcp Bus (SSE, debate progress)** — the Rust command `discover_moa_bus`
  scans `<MOAMCP_HOME|~/.moamcp>/instances/*.json` and HTTP-probes
  `GET /tasks` (200 ms); the frontend polls it every 3 s, picks a task
  (a picker is shown for 0 or multiple tasks), and streams
  `GET /subscribe?task_id=` via `EventSource`. The debate UI is a port of the
  Bus's built-in card. The Bus sends `Access-Control-Allow-Origin: *`, so the
  webview's `EventSource`/`fetch` calls (origin `http://tauri.localhost`) are
  allowed.
- **Agent status** — `statusPanel.ts` picks the source, omkc-status first:
  1. **omkc-status (SSE, preferred)** — `discover_omkc_status` reads
     `<omkc home>/status/server.json` for the port and probes `GET /health`
     (200 ms); a missing/stale file falls back to scanning ports
     39627..39637. The frontend (`omkcStatus.ts`) then consumes `GET /events`
     directly (the service sends CORS `*`): a first `snapshot` frame with the
     full folded state table, then per-agent `agent` frames. The service
     hands out already-folded per-agent state (model / contextTokens /
     phase-or-busy / `lastToolCall` / `subagents` / `source` / `stale`), so
     rendering is a plain upsert; the tool log is derived by diffing
     `lastToolCall` between consecutive states (the schema carries no result
     text, only `isError`). Each row carries `source` (`wire`|`omkc`) and
     `home` (`omkc`|`kimi-code`, when the build provides it) corner badges.
  2. **kap-server (WebSocket, fallback)** — `discover_kap_server` scans BOTH
     `<omkc home>/server/instances/*.json` and
     `<kimi-code home>/server/instances/*.json` (omkc first, each with its
     own `server.token`), normalizes wildcard hosts to `127.0.0.1`, and
     probes `GET /api/v1/sessions` (300 ms; earliest `started_at` wins;
     401/403 means the token is wrong → that home is skipped). All kap-server
     **REST** is proxied through Rust (`kap_list_sessions`) because
     kap-server sends no CORS headers. The **WebSocket** is opened by the
     frontend (`kapWs.ts`) directly (WS is not CORS-gated) at
     `ws://<host>:<port>/api/v1/ws` with the token in the subprotocol
     (`kimi-code.bearer.<token>`, since the webview cannot set upgrade
     headers), then `client_hello` with `subscriptions: [<sessionId>]` and
     **no** `transcript` field (a transcript grade would suppress the raw
     `session_event` types this panel renders). Reconnects with 3 s backoff.
  3. Neither reachable → the panel degrades to a hint.

Home resolution: omkc home = `OMKC_HOME` > `KIMI_CODE_HOME` > `~/.omkc`;
kimi-code home = `KIMI_CODE_HOME` > `~/.kimi-code`.

Both backends project onto the same row model (`agentsView.ts`), so the
panel DOM never knows which source feeds it. Each half degrades
independently: no Bus → "等待 moamcp Bus…"; no status source → "未检测到
kap-server（omkc web）— agent 状态不可用".

Untrusted content (transcript turns, tool output) is rendered via
`textContent` only — never `innerHTML`.

## Layout

- `src/` — Vite + vanilla TypeScript frontend: `main.ts` bootstrap, `bus.ts`
  moamcp half, `statusPanel.ts` source selection, `omkcStatus.ts` /
  `kapWs.ts` the two status backends, `agentsView.ts` the shared renderer,
  `style.css`.
- `src-tauri/` — Rust backend: discovery commands, REST proxy, tray,
  single-instance, window setup.

## Development

```sh
npm install
npm run dev        # vite dev server on :1420
npx tauri dev      # run the app against the dev server
npx tauri build    # release build → src-tauri/target/release/moa-card.exe
```

The release exe is distributed by copying it to `~/.omkc/bin/moa-card.exe`.

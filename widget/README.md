# moa-card (widget/)

Tauri v2 floating desktop card for [moamcp](https://github.com/) debates, with a live
kap-server agent-status side panel. Single frameless always-on-top window
(380×560, top-right of the screen), tray icon with Show/Hide + Quit,
single-instance (a second launch focuses the existing window).

## Architecture

Two data sources, rendered side by side in one card:

- **moamcp Bus (SSE, debate progress)** — the Rust command `discover_moa_bus`
  scans `<MOAMCP_HOME|~/.moamcp>/instances/*.json` and HTTP-probes
  `GET /tasks` (200 ms); the frontend polls it every 3 s, picks a task
  (a picker is shown for 0 or multiple tasks), and streams
  `GET /subscribe?task_id=` via `EventSource`. The debate UI is a port of the
  Bus's built-in card (`../src/frontend.ts`). The Bus sends
  `Access-Control-Allow-Origin: *`, so the webview's `EventSource`/`fetch`
  calls (origin `http://tauri.localhost`) are allowed.
- **kimi-code kap-server (WebSocket, agent live state)** — `discover_kap_server`
  scans `<KIMI_CODE_HOME|~/.kimi-code>/server/instances/*.json`, normalizes
  wildcard hosts to `127.0.0.1`, and probes `GET /api/v1/sessions` with the
  bearer token from `<home>/server.token` (300 ms; earliest `started_at` wins;
  401/403 means the token is wrong → treated as unavailable). All kap-server
  **REST** is proxied through Rust (`kap_list_sessions`) because kap-server
  sends no CORS headers. The **WebSocket** is opened by the frontend directly
  (WS is not CORS-gated) at `ws://<host>:<port>/api/v1/ws` with the token in
  the subprotocol (`kimi-code.bearer.<token>`, since the webview cannot set
  upgrade headers), then `client_hello` with `subscriptions: [<sessionId>]`
  and **no** `transcript` field (a transcript grade would suppress the raw
  `session_event` types this panel renders). Renders `agent.status.updated`
  rows (model / context tokens / phase), `subagent.*` lifecycle, and a
  scrolling tool-call log (`tool.call.started` / `tool.result`, errors in
  red, output truncated to 120 chars). Reconnects with 3 s backoff.

Each half degrades independently: no Bus → "等待 moamcp Bus…"; no kap-server →
"未检测到 kap-server（omkc web）— agent 状态不可用".

Untrusted content (transcript turns, tool output) is rendered via
`textContent` only — never `innerHTML`.

## Layout

- `src/` — Vite + vanilla TypeScript frontend (`main.ts` bootstrap, `bus.ts`
  moamcp half, `kap.ts` kap-server half, `style.css`).
- `src-tauri/` — Rust backend: discovery commands, REST proxy, tray,
  single-instance, window setup.

## Development

```sh
npm install
npm run dev        # vite dev server on :1420
npx tauri dev      # run the app against the dev server
npx tauri build    # release build → src-tauri/target/release/moa-card.exe
```

The release exe is distributed by copying it to `~/.kimi-code/bin/moa-card.exe`.

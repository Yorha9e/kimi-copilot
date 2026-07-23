# kimi-copilot

Tauri v2 floating desktop card (single frameless always-on-top window, 380×560,
top-right of the screen, tray icon, single-instance) that is a companion to
moamcp MOA debates and the kimi-code / omkc CLI:
one half shows the live debate, the other half shows live agent state.

## Data sources and priority

- **MOA debate** — moamcp Bus (SSE). Discovery scans
  `<MOAMCP_HOME|~/.moamcp>/instances/*.json` and probes `GET /tasks`; the card
  then streams `GET /subscribe?task_id=` and renders the debate card
  (progress / roster / transcript / verdict).
- **Agent status** — omkc-status (preferred) → kap-server WS (fallback):
  1. `omkc-status` read-only status service: discovery reads
     `<omkc home>/status/server.json` (probe `GET /health`, 200 ms) with a
     39627..39637 port-scan fallback; the card consumes `GET /events` (SSE:
     full `snapshot` + folded per-agent updates) and renders model / context
     tokens / phase / tool log / subagent lifecycle, with `home` and `source`
     corner badges per agent.
  2. `kap-server` WebSocket fallback: discovery scans BOTH
     `<omkc home>/server/instances` and `<kimi-code home>/server/instances`
     (omkc first, each with its own `server.token`), picks the earliest
     `started_at` live instance, and streams `/api/v1/ws` (bearer token in the
     subprotocol). All kap-server REST is proxied through the Rust side
     (`kap_list_sessions`) because kap-server sends no CORS headers.
  3. Neither reachable → the panel degrades to a hint; the debate half keeps
     working independently.

Home resolution: omkc home = `OMKC_HOME` > `KIMI_CODE_HOME` > `~/.omkc`;
kimi-code home = `KIMI_CODE_HOME` > `~/.kimi-code`.

## Layout

- `widget/` — the whole app (Vite + vanilla TypeScript frontend in
  `widget/src/`, Rust backend in `widget/src-tauri/`). See
  [widget/README.md](widget/README.md) for the architecture details.

## Development

```sh
cd widget
npm install
npm run dev        # vite dev server on :1420
npx tauri dev      # run the app against the dev server
npx tauri build    # release build → widget/src-tauri/target/release/moa-card.exe
```

The release exe is installed by copying it to `~/.omkc/bin/moa-card.exe`
(the omkc launcher reads companions from the new home's `bin/`).

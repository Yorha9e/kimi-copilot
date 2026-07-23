/**
 * moa-card backend: instance discovery (moamcp Bus + omkc-status + kap-server)
 * and the kap-server REST proxy. All kap-server REST goes through Rust because
 * the webview's fetch hits kap-server's missing CORS headers; the WebSocket is
 * opened by the frontend directly (WS is not CORS-gated). omkc-status speaks
 * CORS `*` natively, so its SSE is consumed by the frontend directly.
 */
use serde::Serialize;
use std::fs;
use std::path::PathBuf;
use std::time::Duration;
use tauri::menu::{MenuBuilder, MenuItemBuilder};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Manager};

const MOA_PROBE_TIMEOUT: Duration = Duration::from_millis(200);
const KAP_PROBE_TIMEOUT: Duration = Duration::from_millis(300);
/// omkc-status can block its event loop for seconds during rescans — a 200ms
/// probe would misread a busy-but-alive service as dead. 1s plus the
/// frontend's consecutive-failure hysteresis rides out those stalls.
const STATUS_PROBE_TIMEOUT: Duration = Duration::from_secs(1);
/// omkc-status default port; EADDRINUSE walks port+1, so discovery scans a small window.
const STATUS_PORT_FIRST: u16 = 39627;
const STATUS_PORT_LAST: u16 = 39637;

#[derive(Serialize)]
struct MoaBusInfo {
    port: u16,
}

#[derive(Serialize)]
struct KapServerInfo {
    host: String,
    port: u16,
    token: String,
}

#[derive(Serialize)]
struct OmkcStatusInfo {
    port: u16,
}

/// `<env override>` if set, else `~/<default_dir>`.
fn home_under(env_key: &str, default_dir: &str) -> PathBuf {
    if let Ok(v) = std::env::var(env_key) {
        if !v.is_empty() {
            return PathBuf::from(v);
        }
    }
    dirs::home_dir().unwrap_or_default().join(default_dir)
}

/// Official kimi-code home: `KIMI_CODE_HOME` > `~/.kimi-code`.
fn kimi_code_home() -> PathBuf {
    home_under("KIMI_CODE_HOME", ".kimi-code")
}

/// omkc (community fork) home: `OMKC_HOME` > `KIMI_CODE_HOME` > `~/.omkc`.
fn omkc_home() -> PathBuf {
    if let Ok(v) = std::env::var("OMKC_HOME") {
        if !v.is_empty() {
            return PathBuf::from(v);
        }
    }
    home_under("KIMI_CODE_HOME", ".omkc")
}

/// Read `*.json` instance files from `dir`, best-effort (unparseable files are skipped).
fn read_instance_jsons(dir: &PathBuf) -> Vec<serde_json::Value> {
    let mut out = Vec::new();
    let entries = match fs::read_dir(dir) {
        Ok(e) => e,
        Err(_) => return out,
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        if let Ok(text) = fs::read_to_string(&path) {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) {
                out.push(v);
            }
        }
    }
    out
}

/// Scan `<MOAMCP_HOME|~/.moamcp>/instances/*.json` and HTTP-probe each entry's
/// `GET /tasks` (200ms); the first entry whose probe passes wins. The probe is
/// the de-facto liveness check — stale registry entries just fail it.
#[tauri::command]
async fn discover_moa_bus() -> Option<MoaBusInfo> {
    let dir = home_under("MOAMCP_HOME", ".moamcp").join("instances");
    let mut candidates: Vec<(u64, u16)> = Vec::new();
    for v in read_instance_jsons(&dir) {
        if let Some(port) = v.get("port").and_then(|p| p.as_u64()) {
            let started_at = v.get("started_at").and_then(|s| s.as_u64()).unwrap_or(0);
            if let Ok(port) = u16::try_from(port) {
                candidates.push((started_at, port));
            }
        }
    }
    candidates.sort();
    let client = reqwest::Client::builder()
        .timeout(MOA_PROBE_TIMEOUT)
        .build()
        .ok()?;
    for (_, port) in candidates {
        let url = format!("http://127.0.0.1:{port}/tasks");
        if let Ok(resp) = client.get(&url).send().await {
            if resp.status().as_u16() == 200 {
                return Some(MoaBusInfo { port });
            }
        }
    }
    None
}

/// omkc-status discovery: read `<omkc home>/status/server.json` for the bound
/// port and probe `GET /health` (200ms). The file may be missing or stale
/// (killed processes leave it behind), so a failed probe falls back to
/// scanning the default port window 39627..=39637. Returns the first port
/// whose health probe passes.
#[tauri::command]
async fn discover_omkc_status() -> Option<OmkcStatusInfo> {
    let client = reqwest::Client::builder()
        .timeout(STATUS_PROBE_TIMEOUT)
        .build()
        .ok()?;
    let file = omkc_home().join("status").join("server.json");
    if let Ok(text) = fs::read_to_string(&file) {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) {
            if let Some(port) = v
                .get("port")
                .and_then(|p| p.as_u64())
                .and_then(|p| u16::try_from(p).ok())
            {
                if status_health_ok(&client, port).await {
                    return Some(OmkcStatusInfo { port });
                }
                // Stale server.json — fall through to the port scan.
            }
        }
    }
    for port in STATUS_PORT_FIRST..=STATUS_PORT_LAST {
        if status_health_ok(&client, port).await {
            return Some(OmkcStatusInfo { port });
        }
    }
    None
}

async fn status_health_ok(client: &reqwest::Client, port: u16) -> bool {
    let url = format!("http://127.0.0.1:{port}/health");
    match client.get(&url).send().await {
        Ok(resp) => resp.status().as_u16() == 200,
        Err(_) => false,
    }
}

/// kap-server discovery over BOTH homes, omkc first: scan
/// `<home>/server/instances/*.json` (snake_case entries) with that home's
/// `server.token`, probe `GET /api/v1/sessions` (300ms), and pick the live
/// instance with the earliest `started_at`. 200 = usable; 401/403 = server
/// alive but the token is wrong → that home is skipped (logged).
#[tauri::command]
async fn discover_kap_server() -> Option<KapServerInfo> {
    let mut homes = vec![omkc_home(), kimi_code_home()];
    homes.dedup(); // identical when KIMI_CODE_HOME feeds both resolutions
    for home in homes {
        if let Some(info) = discover_kap_in_home(&home).await {
            return Some(info);
        }
    }
    None
}

async fn discover_kap_in_home(home: &PathBuf) -> Option<KapServerInfo> {
    let token = fs::read_to_string(home.join("server.token"))
        .ok()
        .map(|t| t.trim().to_string())?;
    if token.is_empty() {
        eprintln!("moa-card: {} is empty", home.join("server.token").display());
        return None;
    }
    let client = reqwest::Client::builder()
        .timeout(KAP_PROBE_TIMEOUT)
        .build()
        .ok()?;

    let mut live: Vec<(u64, String, u16)> = Vec::new();
    for v in read_instance_jsons(&home.join("server").join("instances")) {
        let (Some(host), Some(port)) = (
            v.get("host").and_then(|h| h.as_str()),
            v.get("port").and_then(|p| p.as_u64()),
        ) else {
            continue;
        };
        let Ok(port) = u16::try_from(port) else { continue };
        // Wildcard binds are reachable on loopback.
        let host = match host {
            "0.0.0.0" | "::" => "127.0.0.1".to_string(),
            other => other.to_string(),
        };
        let started_at = v.get("started_at").and_then(|s| s.as_u64()).unwrap_or(0);
        let url = format!("http://{host}:{port}/api/v1/sessions");
        match client.get(&url).bearer_auth(&token).send().await {
            Ok(resp) => {
                let status = resp.status().as_u16();
                if status == 200 {
                    live.push((started_at, host, port));
                } else if status == 401 || status == 403 {
                    eprintln!(
                        "moa-card: kap-server at {host}:{port} (home {}) is alive but rejected the token ({status})",
                        home.display()
                    );
                    return None;
                }
            }
            Err(_) => { /* stale entry — the probe is the liveness check */ }
        }
    }
    live.sort();
    live.first().map(|(_, host, port)| KapServerInfo {
        host: host.clone(),
        port: *port,
        token,
    })
}

/// Rust-side proxy for `GET /api/v1/sessions` (the webview cannot call it
/// cross-origin). The response JSON is passed through untouched.
#[tauri::command]
async fn kap_list_sessions(host: String, port: u16, token: String) -> Result<serde_json::Value, String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(5))
        .build()
        .map_err(|e| e.to_string())?;
    let url = format!("http://{host}:{port}/api/v1/sessions");
    let resp = client
        .get(&url)
        .bearer_auth(&token)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let status = resp.status();
    let body = resp.text().await.map_err(|e| e.to_string())?;
    if !status.is_success() {
        return Err(format!("kap-server {status}: {body}"));
    }
    serde_json::from_str(&body).map_err(|e| e.to_string())
}

fn toggle_window(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        if w.is_visible().unwrap_or(false) {
            let _ = w.hide();
        } else {
            let _ = w.show();
            let _ = w.set_focus();
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            // Second launch: focus the existing window instead of a new instance.
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.show();
                let _ = w.set_focus();
            }
        }))
        .setup(|app| {
            let window = app.get_webview_window("main").expect("main window");

            // Initial position: top-right corner of the current monitor.
            if let Ok(Some(monitor)) = window.current_monitor() {
                let scale = monitor.scale_factor();
                let logical_w = monitor.size().width as f64 / scale;
                let _ = window.set_position(tauri::Position::Logical(
                    tauri::LogicalPosition::new(logical_w - 380.0 - 16.0, 16.0),
                ));
            }

            // Closing the window hides it to the tray instead of exiting.
            let w = window.clone();
            window.on_window_event(move |event| {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let _ = w.hide();
                }
            });

            // Tray: show/hide + quit.
            let toggle = MenuItemBuilder::with_id("toggle", "Show / Hide").build(app)?;
            let quit = MenuItemBuilder::with_id("quit", "Quit").build(app)?;
            let menu = MenuBuilder::new(app).items(&[&toggle, &quit]).build()?;
            let mut tray = TrayIconBuilder::new()
                .menu(&menu)
                .tooltip("MOA Card")
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "toggle" => toggle_window(app),
                    "quit" => app.exit(0),
                    _ => {}
                });
            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            let _tray = tray.build(app)?;

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            discover_moa_bus,
            discover_omkc_status,
            discover_kap_server,
            kap_list_sessions
        ])
        .run(tauri::generate_context!())
        .expect("error while running moa-card");
}

fn main() {
    run();
}

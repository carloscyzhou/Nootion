//! Nootion for Windows, macOS, Linux and Android (for Googlebooks).
//!
//! The window first shows a small built-in page (`launcher/`) to pick or add a Nootion server, then loads that
//! server's own web app: the interface, offline mode and updates all come from the server, as in a browser.
//! Pages loaded from a server get no access to the app's commands (see `capabilities/default.json`).
//! "On this computer" runs that same server in the background, with its data in the app's folder (`local.rs`).
//! The Android build has no menu bar and no local server: it only connects to Nootion servers. Its servers' pages
//! get `window.nootionApp` instead (`switch_server_script`), so the web app shows a "Switch server" button.

mod i18n;
mod local;
#[cfg(desktop)]
mod menu;
mod probe;
mod profiles;
mod tray;

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

use tauri::webview::{NewWindowResponse, PageLoadEvent};
use tauri::{AppHandle, Manager, State, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_opener::OpenerExt;

use profiles::{Profile, Profiles, Store};

pub struct AppState {
    store: Store,
    profiles: Mutex<Profiles>,
}

pub(crate) const MAIN: &str = "main";

/// `Profiles::last` when the local space was opened last.
const LOCAL: &str = "local";

fn save(state: &AppState, profiles: &Profiles) -> Result<(), String> {
    state.store.save(profiles)
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct LauncherState {
    profiles: Vec<Profile>,
    last: Option<String>,
    /// The launcher's language: "en", "fr", "de", "es" or "it".
    lang: &'static str,
    version: &'static str,
    /// Whether this build ships the local server.
    local_available: bool,
    /// The Android build: no menu bar, the launcher speaks of the device instead of the computer.
    mobile: bool,
}

#[tauri::command]
fn launcher_state(app: AppHandle, state: State<'_, AppState>) -> LauncherState {
    let p = state.profiles.lock().unwrap();
    LauncherState {
        profiles: p.sorted(),
        last: p.last.clone(),
        lang: i18n::lang().code(),
        version: env!("NOOTION_DESKTOP_VERSION"),
        local_available: local::available(&app),
        mobile: cfg!(mobile),
    }
}

/// Starts the local server if needed, signs in and shows the local space.
#[tauri::command]
async fn open_local(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
    local: State<'_, local::Local>,
) -> Result<(), String> {
    let (port, token) = local.ensure_started(&app).await?;
    let url = local::sign_in_url(port, &token).await?;
    {
        let mut p = state.profiles.lock().unwrap();
        p.last = Some(LOCAL.into());
        save(&state, &p)?;
    }
    let _ = window.set_title(i18n::tr([
        "On this computer · Nootion",
        "Sur cet ordinateur · Nootion",
        "Auf diesem Computer · Nootion",
        "En este ordenador · Nootion",
        "Su questo computer · Nootion",
    ]));
    window.navigate(Url::parse(&url).map_err(|e| e.to_string())?).map_err(|e| e.to_string())
}

#[tauri::command]
async fn check_server(url: String) -> Result<probe::ProbeOk, probe::ProbeError> {
    probe::probe(&url).await
}

/// Checks the server again, then saves it. Returns the saved profile.
#[tauri::command]
async fn add_server(state: State<'_, AppState>, url: String, name: String) -> Result<Profile, probe::ProbeError> {
    let ok = probe::probe(&url).await?;
    let mut p = state.profiles.lock().unwrap();
    let profile = p.upsert(&name, &ok.url, ok.version);
    save(&state, &p).map_err(|e| probe::ProbeError { code: "save_failed", detail: Some(e) })?;
    Ok(profile)
}

#[tauri::command]
fn remove_server(state: State<'_, AppState>, id: String) -> Result<(), String> {
    let mut p = state.profiles.lock().unwrap();
    p.remove(&id);
    save(&state, &p)
}

/// Loads the server's web app in the window.
#[tauri::command]
fn open_server(window: WebviewWindow, state: State<'_, AppState>, id: String) -> Result<(), String> {
    let profile = {
        let mut p = state.profiles.lock().unwrap();
        let profile = p.touch(&id).ok_or("unknown")?;
        save(&state, &p)?;
        profile
    };
    let url = Url::parse(&profile.url).map_err(|e| e.to_string())?;
    let _ = window.set_title(&format!("{} · Nootion", profile.name));
    window.navigate(url).map_err(|e| e.to_string())
}

/// Back to the server picker. `?choose` keeps it from reopening the last server by itself.
#[cfg(desktop)] // from the menu bar
pub(crate) fn show_launcher(app: &AppHandle) {
    let Some(window) = app.get_webview_window(MAIN) else { return };
    let _ = window.set_title("Nootion");
    if let Ok(url) = launcher_url(app).join("index.html?choose=1") {
        let _ = window.navigate(url);
    }
}

/// `tauri://localhost/` on macOS and Linux, `http://tauri.localhost/` on Windows and Android.
fn launcher_url(app: &AppHandle) -> Url {
    let _ = app;
    #[cfg(any(windows, target_os = "android"))]
    let base = "http://tauri.localhost/";
    #[cfg(not(any(windows, target_os = "android")))]
    let base = "tauri://localhost/";
    if cfg!(dev) {
        if let Some(dev) = app.config().build.dev_url.clone() {
            return dev;
        }
    }
    Url::parse(base).expect("static url")
}

/// Run at the start of every page of the window. On a server's pages, `window.nootionApp.switchServer()` goes back
/// to the server picker; the web app shows a "Switch server" button when it exists. It's only a link to the
/// picker: like the rest of the server's page, it gets no access to the app's commands.
#[cfg(mobile)]
fn switch_server_script(app: &AppHandle) -> String {
    let picker = launcher_url(app).join("index.html?choose=1").expect("static url");
    let origin = launcher_url(app).origin().ascii_serialization();
    format!(
        r#"(() => {{
  if (location.origin === {origin:?}) return;
  const picker = {picker:?};
  Object.defineProperty(window, "nootionApp", {{
    value: Object.freeze({{ switchServer: () => location.assign(picker) }}),
  }});
}})();"#,
        picker = picker.as_str(),
    )
}

pub(crate) fn is_launcher(app: &AppHandle, url: &Url) -> bool {
    url.origin() == launcher_url(app).origin()
}

fn create_main_window(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    let handle = app.clone();
    let opener = app.clone();
    let tear = app.clone();
    let builder = WebviewWindowBuilder::new(app, MAIN, WebviewUrl::App("index.html".into()));
    #[cfg(desktop)]
    let builder = builder.title("Nootion").inner_size(1280.0, 840.0).min_inner_size(400.0, 500.0).center();
    // No menu bar on Android: the web app offers to switch servers itself.
    #[cfg(mobile)]
    let builder = builder.initialization_script(switch_server_script(app));
    builder
        // On Windows, the webview's native drag and drop handler (made to receive dropped files) takes every drag,
        // so the page's HTML5 drag and drop never starts: blocks, sidebar pages, board cards... could not be moved.
        // Without it, dropped files reach the page as in a browser. Nothing here listens to Tauri's drop events.
        .disable_drag_drop_handler()
        // Links that open a new tab: the server's pages in another window of the app, the rest in the default browser.
        .on_new_window(move |url, _features| {
            route_new_window(&opener, url.clone());
            NewWindowResponse::Deny
        })
        .initialization_script(DESKTOP_FLAG)
        .on_navigation(move |url| torn_off(&tear, url))
        .on_page_load(move |window, payload| {
            if payload.event() != PageLoadEvent::Finished {
                return;
            }
            let on_server = !is_launcher(&handle, payload.url());
            #[cfg(desktop)]
            menu::set_server_items(&handle, on_server);
            if !on_server {
                let _ = window.set_title("Nootion");
            }
        })
        .build()
}

/// Labels of the windows opened on a page ("Open in a new window"), each its own.
static NEXT_PAGE_WINDOW: AtomicUsize = AtomicUsize::new(1);

/// Where a link opened in a new tab goes: a page of the server shown in the main window opens in another window of the
/// app; files of the server (under /api/, to download) and other sites go to the default browser.
fn route_new_window(app: &AppHandle, url: Url) {
    let server = app.get_webview_window(MAIN).and_then(|w| w.url().ok());
    let own_page = server.is_some_and(|s| s.origin() == url.origin() && !is_launcher(app, &s)) && !url.path().starts_with("/api/");
    if own_page {
        open_page_window(app, url, None);
    } else if matches!(url.scheme(), "http" | "https" | "mailto") {
        let _ = app.opener().open_url(url.as_str(), None::<&str>);
    }
}

/// Tells the server's pages they are in the app (no access to it is given): a tab dragged out of the window then asks
/// for a window by going to TEAR_OFF, as the webview opens no window outside a click.
const DESKTOP_FLAG: &str = "window.__NOOTION_DESKTOP__ = true; window.__NOOTION_OPENS_URLS__ = true;";
const TEAR_OFF: &str = "/__nootion/new-window";
/// A page asking for another site in the default browser (OPEN_URL?url=https://…).
const OPEN_URL: &str = "/__nootion/open-url";

/// The address asked for with OPEN_URL: the web and email only, never a file or another app's own scheme.
fn asked_url(url: &Url) -> Option<Url> {
    let target = url.query_pairs().find(|(k, _)| k == "url").and_then(|(_, v)| Url::parse(&v).ok())?;
    matches!(target.scheme(), "http" | "https" | "mailto").then_some(target)
}

/// A page asking for a window of its own (TEAR_OFF?path=/page/…&x=…&y=…): opened on the same server, at that place
/// of the screen when given (where a tab was let go), the page left as it is.
/// Same for OPEN_URL: opened in the default browser. True for any other address, which the window loads.
fn torn_off(app: &AppHandle, url: &Url) -> bool {
    if url.path() == OPEN_URL {
        if let Some(target) = asked_url(url) {
            let _ = app.opener().open_url(target.as_str(), None::<&str>);
        }
        return false;
    }
    if url.path() != TEAR_OFF {
        return true;
    }
    let param = |name: &str| url.query_pairs().find(|(k, _)| k == name).map(|(_, v)| v.into_owned());
    let at = param("x").zip(param("y")).and_then(|(x, y)| Some((x.parse::<f64>().ok()?, y.parse::<f64>().ok()?)));
    if let Some(target) = param("path").filter(|p| p.starts_with('/') && !p.starts_with("//")).and_then(|p| url.join(&p).ok()) {
        open_page_window(app, target, at.filter(|(x, y)| x.is_finite() && y.is_finite()));
    }
    false
}

/// Another window of the app on a page of the server, with the same session (the webviews share their cookies).
fn open_page_window(app: &AppHandle, url: Url, at: Option<(f64, f64)>) {
    let app = app.clone();
    // Not built within the webview's own callback, which can block it on Windows.
    tauri::async_runtime::spawn(async move {
        let label = format!("page-{}", NEXT_PAGE_WINDOW.fetch_add(1, Ordering::Relaxed));
        let opener = app.clone();
        let tear = app.clone();
        let mut builder = WebviewWindowBuilder::new(&app, label, WebviewUrl::External(url)).title("Nootion").inner_size(1100.0, 800.0);
        if let Some((x, y)) = at {
            builder = builder.position(x, y);
        }
        let _ = builder
            .min_inner_size(400.0, 500.0)
            .disable_drag_drop_handler()
            .on_new_window(move |url, _features| {
                route_new_window(&opener, url.clone());
                NewWindowResponse::Deny
            })
            .initialization_script(DESKTOP_FLAG)
            .on_navigation(move |url| torn_off(&tear, url))
            .build();
    });
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    #[cfg(desktop)]
    let builder = builder
        // A second launch brings the open window to the front instead of starting another app.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(w) = app.get_webview_window(MAIN) {
                let _ = w.unminimize();
                let _ = w.show();
                let _ = w.set_focus();
            }
        }))
        // The menu bar window goes under its icon, wherever that is; a page's window where it was asked for (labels
        // of page windows come back from one run to the next, with the place of another window).
        .plugin(
            tauri_plugin_window_state::Builder::default().with_filter(|label| label != tray::WIDGET && !label.starts_with("page-")).build(),
        );
    builder
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![launcher_state, check_server, add_server, remove_server, open_server, open_local])
        .setup(|app| {
            let dir = app.path().app_config_dir()?;
            let store = Store::new(&dir);
            let profiles = store.load();
            app.manage(AppState { store, profiles: Mutex::new(profiles) });
            app.manage(local::Local::default());
            #[cfg(desktop)]
            {
                app.set_menu(menu::build(app.handle())?)?;
                app.on_menu_event(menu::handle);
            }
            create_main_window(app.handle())?;
            tray::build(app.handle())?;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Nootion")
        .run(|app, event| {
            // Quitting closes the local server's database cleanly.
            if let tauri::RunEvent::Exit = event {
                app.state::<local::Local>().stop();
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opens_only_the_web_and_email_in_the_browser() {
        let asked = |target: &str| {
            let mut url = Url::parse("https://notes.example.com/__nootion/open-url").unwrap();
            url.query_pairs_mut().append_pair("url", target);
            asked_url(&url).map(|u| u.to_string())
        };
        assert_eq!(asked("https://github.com/a/b?c=1&d=2#e").as_deref(), Some("https://github.com/a/b?c=1&d=2#e"));
        assert_eq!(asked("mailto:a@example.com").as_deref(), Some("mailto:a@example.com"));
        assert_eq!(asked("file:///etc/passwd"), None);
        assert_eq!(asked("/page/1"), None);
    }
}

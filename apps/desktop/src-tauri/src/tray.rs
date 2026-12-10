//! The menu bar icon (the tray on Windows and Linux): a click shows what is coming up — events, dated to-dos and
//! notifications — in a small window under it. That window shows the `/widget` page of the server open in the main
//! window, signed in as there; its links open in the main window.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{
    AppHandle, LogicalPosition, Manager, PhysicalPosition, PhysicalSize, Rect, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    WindowEvent,
};

use crate::i18n::tr;
use crate::{is_launcher, MAIN};

/// A server older than the widget sends `/widget` on to its home page: a notice instead of a page squeezed in.
const OLD_SERVER: &str = r#"setTimeout(() => {
  if (location.pathname.startsWith("/widget")) return;
  document.documentElement.innerHTML = '<body style="margin:0;font:14px -apple-system,system-ui,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;padding:24px;box-sizing:border-box;text-align:center;color:#555">' + __TEXT__ + '</body>';
}, 1500);"#;

pub(crate) const WIDGET: &str = "widget";
const WIDTH: f64 = 360.0;
const HEIGHT: f64 = 520.0;
const OPEN: &str = "tray-open";
const SWITCH: &str = "tray-switch";
const QUIT: &str = "tray-quit";

/// When the small window last hid because it lost the focus: a click on the icon that closes it first takes the
/// focus away, and must not open it again.
static HIDDEN_AT: Mutex<Option<Instant>> = Mutex::new(None);

pub fn build(app: &AppHandle) -> tauri::Result<()> {
    let open = MenuItem::with_id(
        app,
        OPEN,
        tr(["Open Nootion", "Ouvrir Nootion", "Nootion öffnen", "Abrir Nootion", "Apri Nootion"]),
        true,
        None::<&str>,
    )?;
    let switch = MenuItem::with_id(
        app,
        SWITCH,
        tr(["Switch server…", "Changer de serveur…", "Server wechseln…", "Cambiar de servidor…", "Cambia server…"]),
        true,
        None::<&str>,
    )?;
    let quit = MenuItem::with_id(app, QUIT, tr(["Quit", "Quitter", "Beenden", "Salir", "Esci"]), true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &switch, &quit])?;
    TrayIconBuilder::with_id("tray")
        .icon(tauri::include_image!("icons/tray.png"))
        .icon_as_template(true)
        .tooltip("Nootion")
        .menu(&menu)
        // The left click shows the small window; the right click, the menu.
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            OPEN => show_main(app),
            SWITCH => {
                crate::show_launcher(app);
                show_main(app);
            }
            QUIT => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, rect, .. } = event {
                toggle(tray.app_handle(), rect);
            }
        })
        .build(app)?;
    Ok(())
}

fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window(MAIN) {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

/// The server's `/widget` page, for the server open in the main window; none while the server picker shows.
fn widget_url(app: &AppHandle) -> Option<Url> {
    let url = app.get_webview_window(MAIN)?.url().ok()?;
    if is_launcher(app, &url) || !matches!(url.scheme(), "http" | "https") {
        return None;
    }
    url.join("/widget").ok()
}

fn toggle(app: &AppHandle, rect: Rect) {
    if let Some(w) = app.get_webview_window(WIDGET) {
        if w.is_visible().unwrap_or(false) {
            let _ = w.hide();
            return;
        }
    }
    if HIDDEN_AT.lock().unwrap().is_some_and(|at| at.elapsed() < Duration::from_millis(300)) {
        return;
    }
    // No server open yet: the main window, to pick one.
    let Some(target) = widget_url(app) else {
        show_main(app);
        return;
    };
    let widget = match app.get_webview_window(WIDGET) {
        Some(w) => {
            if w.url().map(|u| u.origin() != target.origin()).unwrap_or(true) {
                let _ = w.navigate(target);
            } else {
                // Fresh lists each time it opens.
                let _ = w.eval("window.dispatchEvent(new Event('nootion:widget-shown'))");
            }
            w
        }
        None => match create(app, target) {
            Ok(w) => w,
            Err(_) => return,
        },
    };
    place(&widget, rect);
    let _ = widget.show();
    let _ = widget.set_focus();
}

/// Centred under the icon, on the display it was clicked on: positions there are worked out with that display's own
/// scale, and kept inside it.
fn place(widget: &WebviewWindow, rect: Rect) {
    let monitors = widget.available_monitors().unwrap_or_default();
    // The display holding the icon: tried with each one's scale, since the icon's position may be given in points.
    let found = monitors.iter().find_map(|m| {
        let scale = m.scale_factor();
        let pos: PhysicalPosition<f64> = rect.position.to_physical(scale);
        let size: PhysicalSize<f64> = rect.size.to_physical(scale);
        let (cx, cy) = (pos.x + size.width / 2.0, pos.y + size.height / 2.0);
        let (mx, my) = (m.position().x as f64, m.position().y as f64);
        let (mw, mh) = (m.size().width as f64, m.size().height as f64);
        (cx >= mx && cx < mx + mw && cy >= my && cy < my + mh).then_some((m, pos, size))
    });
    let Some((monitor, pos, size)) = found else {
        // Unknown display: under the icon as given.
        let scale = widget.scale_factor().unwrap_or(1.0);
        let pos: PhysicalPosition<f64> = rect.position.to_physical(scale);
        let _ = widget.set_position(PhysicalPosition::new(pos.x, pos.y));
        return;
    };
    // In points of that display: macOS places windows in points, whatever display they are on.
    let scale = monitor.scale_factor();
    let (left, top) = (monitor.position().x as f64 / scale, monitor.position().y as f64 / scale);
    let (width, height) = (monitor.size().width as f64 / scale, monitor.size().height as f64 / scale);
    let (icon_x, icon_y) = (pos.x / scale, pos.y / scale);
    let (icon_w, icon_h) = (size.width / scale, size.height / scale);
    // Not clamp: it panics on a display smaller than the window.
    let x = (icon_x + icon_w / 2.0 - WIDTH / 2.0).min(left + width - WIDTH).max(left);
    let y = if icon_y - top > height / 2.0 {
        // The taskbar is at the bottom (Windows): above the icon.
        icon_y - HEIGHT - 4.0
    } else {
        icon_y + icon_h + 4.0
    };
    let _ = widget.set_position(LogicalPosition::new(x, y.min(top + height - HEIGHT).max(top)));
}

fn create(app: &AppHandle, url: Url) -> tauri::Result<WebviewWindow> {
    let handle = app.clone();
    let window = WebviewWindowBuilder::new(app, WIDGET, WebviewUrl::External(url))
        .title("Nootion")
        .inner_size(WIDTH, HEIGHT)
        .resizable(false)
        .decorations(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .visible(false)
        .on_page_load(|w, payload| {
            if payload.event() == tauri::webview::PageLoadEvent::Finished {
                let text = tr([
                    "This server is older than the menu bar window. Update it to see your upcoming events, to-dos and notifications here.",
                    "Ce serveur est plus ancien que la fenêtre de la barre des menus. Mettez-le à jour pour voir ici vos événements, tâches et notifications.",
                    "Dieser Server ist älter als das Menüleistenfenster. Aktualisiere ihn, um hier Termine, Aufgaben und Benachrichtigungen zu sehen.",
                    "Este servidor es anterior a la ventana de la barra de menús. Actualízalo para ver aquí tus eventos, tareas y notificaciones.",
                    "Questo server è più vecchio della finestra della barra dei menu. Aggiornalo per vedere qui eventi, attività e notifiche.",
                ]);
                let _ = w.eval(OLD_SERVER.replace("__TEXT__", &format!("{text:?}")));
            }
        })
        // Its links (a page, a to-do, "Open Nootion") open in the main window.
        .on_navigation(move |url| {
            if url.path().starts_with("/widget") || !matches!(url.scheme(), "http" | "https") {
                return true;
            }
            if let Some(main) = handle.get_webview_window(MAIN) {
                let _ = main.navigate(url.clone());
            }
            show_main(&handle);
            if let Some(w) = handle.get_webview_window(WIDGET) {
                let _ = w.hide();
            }
            false
        })
        .build()?;
    let hide = window.clone();
    window.on_window_event(move |event| {
        if let WindowEvent::Focused(false) = event {
            *HIDDEN_AT.lock().unwrap() = Some(Instant::now());
            let _ = hide.hide();
        }
    });
    Ok(window)
}

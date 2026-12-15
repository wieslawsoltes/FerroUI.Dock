//! Browser WebAssembly entry point for the FerroDock ReactiveUI sample.
//!
//! Configured for the ProGPU WebGPU backend, real multi-window browser support enabled by default
//! (`HostWindow` opens real separate browser windows via `window.open`), separate Inter font
//! assets loaded in parallel by `ferroui-loader.js`, `BrowserNavigationHistory` in `Hash` mode,
//! and `BrowserAppState` session persistence across reloads.

#![cfg_attr(target_os = "emscripten", no_main)]

use ferrodock_model::controls::IRootDock;
use ferrodock_model::core::IDock;
use ferrodock_reactiveui_sample::view_models::MainWindowViewModel;
use ferrodock_reactiveui_sample::App;
use ferrodock_settings::AppBuilderExtensions as DockAppBuilderExtensions;
use ferrodock_settings::DockSettings;
use ferroui_base::logging::LogEventLevel;
use ferroui_base::media::FontManagerOptions;
use ferroui_base::metadata::from_markup_value;
use ferroui_base::styling::ThemeVariant;
use ferroui_base::reactive::IDisposable;
use ferroui_browser::interop::canvas_helper::{
    RENDER_TARGET_KIND_SOFTWARE, RENDER_TARGET_KIND_WEB_GL, RENDER_TARGET_KIND_WEB_GPU,
};
use ferroui_browser::rendering::RenderStatistics;
use ferroui_browser::{
    BrowserAppBuilder, BrowserAppState, BrowserNavigationHistory, BrowserNavigationMode,
    BrowserNavigationOptions, BrowserPlatformOptions, BrowserRenderer, BrowserRenderingMode,
    BrowserWindowFallbackPolicy, BrowserWindowHostKind,
};
use ferroui_controls::{AppBuilder, Application};
use ferroui_fonts_inter::AppBuilderExtension as InterFontExtension;
use ferroui_progpu::ProGpuApplicationExtensions;
use ferroui_reactiveui_controls::AppBuilderExtensions as ReactiveUiAppBuilderExtensions;
use std::cell::{Cell, RefCell};
use std::rc::Rc;
use wasm_bindgen::prelude::*;

const SESSION_LAYOUT_KEY: &str = "ferrodock.session.layout.json";
const SESSION_ROUTE_KEY: &str = "ferrodock.session.route";

ferroui_base::ferro_thread_local! {
    static NAV_HISTORY: RefCell<Option<BrowserNavigationHistory>> = const { RefCell::new(None) };
    static UNLOAD_SUBSCRIPTION: RefCell<Option<Rc<dyn IDisposable>>> = const { RefCell::new(None) };
    static APPLYING_HISTORY: Cell<bool> = const { Cell::new(false) };
    static MANAGED_WINDOWS: Cell<bool> = const { Cell::new(false) };
    static BROWSER_WINDOWS_ENABLED: Cell<bool> = const { Cell::new(true) };
    static CURRENT_ROUTE: RefCell<String> = RefCell::new("/Home".to_string());
}

/// Entry point invoked by `wwwroot/main.js` after the WASM module and separate font assets load.
#[wasm_bindgen(js_name = runMain)]
pub fn run_main(href: &str) {
    ferroui_browser::register_progpu_renderer(|builder| builder.use_progpu());

    let parsed = parse_query(href);
    DockSettings::set_use_managed_windows(parsed.managed_windows);
    MANAGED_WINDOWS.with(|slot| slot.set(parsed.managed_windows));
    BROWSER_WINDOWS_ENABLED.with(|slot| slot.set(parsed.options.enable_browser_windows));

    let initial_theme = parsed.theme;
    let initial_route =
        BrowserNavigationHistory::initial_route_from_location(&BrowserNavigationMode::Hash)
            .filter(|route| !route.trim().is_empty())
            .or_else(|| {
                BrowserAppState::current()
                    .and_then(|state| state.load_session(SESSION_ROUTE_KEY))
                    .filter(|route| !route.trim().is_empty())
            })
            .unwrap_or_else(|| "/Home".to_string());
    CURRENT_ROUTE.with(|slot| *slot.borrow_mut() = initial_route.clone());

    let initial_route_for_setup = initial_route.clone();
    AppBuilder::configure::<App>()
        .with_inter_font()
        .with(Rc::new(FontManagerOptions {
            default_family_name: Some("fonts:Inter#Inter".to_string()),
            ..Default::default()
        }))
        .use_reactive_ui(|_| {})
        .show_dockable_preview_on_drag(true)
        .set_drag_preview_opacity(0.6)
        .log_to_text_writer(std::io::stdout(), LogEventLevel::Warning, &[])
        .after_setup(move |_| {
            if let Some(theme) = initial_theme.clone() {
                if let Some(app) = Application::current() {
                    app.set_requested_theme_variant(Some(theme));
                }
            }
        })
        .start_browser_app_with_classic_desktop_lifetime("out", &[], Some(parsed.options));

    install_navigation_and_state(&initial_route_for_setup);
}

fn current_main_view_model() -> Option<Rc<MainWindowViewModel>> {
    let app = Application::current()?;
    let lifetime = app.application_lifetime()?;
    let desktop = lifetime.as_classic_desktop_style_application_lifetime()?;
    let main_window = desktop.main_window()?;
    from_markup_value::<Rc<MainWindowViewModel>>(&main_window.data_context())
}

fn current_root_dock() -> Option<Rc<dyn IRootDock>> {
    current_main_view_model()?.layout()
}

fn route_to_dock_view_id(route: &str) -> Option<&'static str> {
    let trimmed = route.trim().trim_start_matches('#').trim_start_matches('/');
    let segment = trimmed.split(&['/', '?', '#'][..]).next().unwrap_or("");
    if segment.eq_ignore_ascii_case("dashboard") {
        Some("Dashboard")
    } else if segment.is_empty() || segment.eq_ignore_ascii_case("home") {
        Some("Home")
    } else {
        None
    }
}

fn dock_view_id_to_route(view_id: &str) -> Option<String> {
    if view_id.eq_ignore_ascii_case("Dashboard") {
        Some("/Dashboard".to_string())
    } else if view_id.eq_ignore_ascii_case("Home") {
        Some("/Home".to_string())
    } else {
        None
    }
}

fn navigate_dock_to_route(route: &str) -> bool {
    let Some(view_id) = route_to_dock_view_id(route) else {
        return false;
    };
    let Some(root) = current_root_dock() else {
        return false;
    };
    let already_active = root
        .active_dockable()
        .is_some_and(|dockable| dockable.id().eq_ignore_ascii_case(view_id));
    if !already_active {
        root.navigate().execute(Some(&view_id.to_owned()));
    }
    let normalized = format!("/{view_id}");
    CURRENT_ROUTE.with(|slot| *slot.borrow_mut() = normalized.clone());
    if let Some(state) = BrowserAppState::current() {
        let _ = state.save_session(SESSION_ROUTE_KEY, &normalized);
    }
    true
}

fn install_navigation_and_state(initial_route: &str) {
    // Apply deep-linked initial route (e.g. `#/Dashboard`) to the active FerroDock root.
    APPLYING_HISTORY.with(|flag| flag.set(true));
    let _ = navigate_dock_to_route(initial_route);
    APPLYING_HISTORY.with(|flag| flag.set(false));

    // Wire Hash-mode SPA navigation so browser Back/Forward and hash links navigate between
    // FerroDock root views without reloading the page or closing open floating browser popups.
    let normalized = route_to_dock_view_id(initial_route)
        .map(|id| format!("/{id}"))
        .unwrap_or_else(|| "/Home".to_string());
    let history = BrowserNavigationHistory::with_options(
        &normalized,
        BrowserNavigationOptions {
            mode: BrowserNavigationMode::Hash,
            initial_state: None,
        },
        |event| {
            APPLYING_HISTORY.with(|flag| flag.set(true));
            let _ = navigate_dock_to_route(&event.route);
            APPLYING_HISTORY.with(|flag| flag.set(false));
        },
    );
    if let Ok(history) = history {
        NAV_HISTORY.with(|slot| *slot.borrow_mut() = Some(history));
    }

    // Mirror user toolbar navigations (`Dashboard` / `Home`) into `BrowserNavigationHistory`.
    if let Some(factory) = current_root_dock().and_then(|root| root.factory()) {
        factory.active_dockable_changed(Rc::new(|args| {
            if APPLYING_HISTORY.with(|flag| flag.get()) {
                return;
            }
            let Some(dockable) = args.dockable() else {
                return;
            };
            let Some(route) = dock_view_id_to_route(&dockable.id()) else {
                return;
            };
            let unchanged = CURRENT_ROUTE.with(|slot| *slot.borrow() == route);
            if unchanged {
                return;
            }
            CURRENT_ROUTE.with(|slot| *slot.borrow_mut() = route.clone());
            if let Some(state) = BrowserAppState::current() {
                let _ = state.save_session(SESSION_ROUTE_KEY, &route);
            }
            NAV_HISTORY.with(|slot| {
                if let Some(history) = slot.borrow().as_ref() {
                    let _ = history.push(&route);
                }
            });
        }));
    }

    // Persist active route and layout JSON snapshot automatically on beforeunload.
    if let Some(state) = BrowserAppState::current() {
        let state_ref = state.clone();
        let sub = state.on_before_unload(Rc::new(move || {
            let route = CURRENT_ROUTE.with(|slot| slot.borrow().clone());
            let _ = state_ref.save_session(SESSION_ROUTE_KEY, &route);
            if let Some(model) = current_main_view_model() {
                if let Ok(json) = model.save_layout_json() {
                    let _ = state_ref.save_session(SESSION_LAYOUT_KEY, &json);
                }
            }
        }));
        UNLOAD_SUBSCRIPTION.with(|slot| *slot.borrow_mut() = Some(sub));
    }
}

/// Floats a dockable by ID (for example `"Tool1"` or `"Document1"`) into a real FerroDock
/// `HostWindow` browser popup window. Call inside a user gesture to avoid browser popup blockers.
#[wasm_bindgen(js_name = dockFloatDockable)]
pub fn dock_float_dockable(dockable_id: &str) -> bool {
    let Some(root) = current_root_dock() else {
        return false;
    };
    let Some(factory) = root.factory() else {
        return false;
    };
    let target_id = dockable_id.to_string();
    let root_as_dock: Rc<dyn IDock> = root;
    let found = factory.find_dockable(
        Some(root_as_dock),
        Some(Rc::new(move |candidate| {
            candidate.is_some_and(|item| item.id() == target_id)
        })),
    );
    let Some(dockable) = found else {
        return false;
    };
    factory.float_dockable(Some(dockable));
    true
}

/// Navigates the FerroDock workspace root view (`"Dashboard"` or `"Home"`) and updates
/// `BrowserNavigationHistory` in `Hash` mode without closing open floating browser windows.
#[wasm_bindgen(js_name = dockNavigate)]
pub fn dock_navigate(target: &str) -> bool {
    let Some(view_id) = route_to_dock_view_id(target) else {
        return false;
    };
    let route = format!("/{view_id}");
    APPLYING_HISTORY.with(|flag| flag.set(true));
    let ok = navigate_dock_to_route(&route);
    APPLYING_HISTORY.with(|flag| flag.set(false));
    if ok {
        NAV_HISTORY.with(|slot| {
            if let Some(history) = slot.borrow().as_ref() {
                let _ = history.push(&route);
            }
        });
    }
    ok
}

/// Closes all open floating FerroDock windows via `IRootDock::exit_windows`.
#[wasm_bindgen(js_name = dockCloseFloatingWindows)]
pub fn dock_close_floating_windows() {
    if let Some(root) = current_root_dock() {
        root.exit_windows().execute(None);
    }
}

/// Serializes the active FerroDock workspace layout JSON and open window snapshots into
/// `BrowserAppState` session storage.
#[wasm_bindgen(js_name = dockSaveSessionState)]
pub fn dock_save_session_state() -> bool {
    let Some(state) = BrowserAppState::current() else {
        return false;
    };
    let route = CURRENT_ROUTE.with(|slot| slot.borrow().clone());
    let route_ok = state.save_session(SESSION_ROUTE_KEY, &route);
    let _saved_windows = state.save_open_windows_snapshot();
    let layout_ok = current_main_view_model()
        .and_then(|model| model.save_layout_json().ok())
        .is_some_and(|json| state.save_session(SESSION_LAYOUT_KEY, &json));
    route_ok && layout_ok
}

/// Returns a JSON snapshot of the FerroDock workspace, active windows, renderer, and session state.
#[wasm_bindgen(js_name = dockState)]
pub fn dock_state() -> String {
    let active_view = current_root_dock()
        .and_then(|root| root.active_dockable())
        .map(|dockable| dockable.id())
        .unwrap_or_default();
    let route = CURRENT_ROUTE.with(|slot| slot.borrow().clone());
    let browser_windows = BROWSER_WINDOWS_ENABLED.with(|slot| slot.get());
    let managed_windows = MANAGED_WINDOWS.with(|slot| slot.get());

    let snapshots = BrowserAppState::current()
        .map(|state| state.open_window_snapshots())
        .unwrap_or_default();
    let windows_json = snapshots
        .into_iter()
        .map(|snap| {
            let host_kind = match snap.host_kind {
                BrowserWindowHostKind::Pending => "pending",
                BrowserWindowHostKind::MainPage => "main",
                BrowserWindowHostKind::Popup => "popup",
                BrowserWindowHostKind::InPageOverlay => "overlay",
            };
            format!(
                "{{\"id\":{},\"title\":{},\"hostKind\":{},\"x\":{},\"y\":{},\"width\":{},\"height\":{}}}",
                snap.id,
                json_string(&snap.title),
                json_string(host_kind),
                snap.x,
                snap.y,
                snap.width,
                snap.height,
            )
        })
        .collect::<Vec<_>>();

    let (pending_snapshots, has_saved_layout, saved_route) = match BrowserAppState::current() {
        Some(state) => (
            state.pending_window_snapshots().len(),
            state
                .load_session(SESSION_LAYOUT_KEY)
                .is_some_and(|s| !s.is_empty()),
            state.load_session(SESSION_ROUTE_KEY).unwrap_or_default(),
        ),
        None => (0, false, String::new()),
    };

    let nav_pos = NAV_HISTORY.with(|slot| {
        slot.borrow()
            .as_ref()
            .map_or(0, BrowserNavigationHistory::position)
    });

    format!(
        "{{\"renderer\":\"ProGPU\",\"browserWindowsEnabled\":{browser_windows},\"managedWindows\":{managed_windows},\"activeView\":{},\"route\":{},\"historyPosition\":{nav_pos},\"windowCount\":{},\"windows\":[{}],\"pendingSnapshots\":{pending_snapshots},\"hasSavedLayout\":{has_saved_layout},\"savedRoute\":{}}}",
        json_string(&active_view),
        json_string(&route),
        windows_json.len(),
        windows_json.join(","),
        json_string(&saved_route),
    )
}

/// Returns ProGPU rendering statistics for diagnostics and browser smoke verification.
#[wasm_bindgen(js_name = dockRendering)]
pub fn dock_rendering() -> String {
    let stats = RenderStatistics::current();
    let kind = match stats.frame_kind {
        RENDER_TARGET_KIND_WEB_GPU => "webgpu",
        RENDER_TARGET_KIND_WEB_GL => "webgl",
        RENDER_TARGET_KIND_SOFTWARE => "software",
        _ => "none",
    };
    format!(
        "renderer=ProGPU;frames={};kind={kind};size={}x{};",
        stats.frames, stats.frame_width, stats.frame_height,
    )
}

struct ParsedQuery {
    options: BrowserPlatformOptions,
    managed_windows: bool,
    theme: Option<ThemeVariant>,
}

fn parse_query(href: &str) -> ParsedQuery {
    let mut options = BrowserPlatformOptions {
        renderer: BrowserRenderer::ProGpu,
        rendering_mode: vec![BrowserRenderingMode::WebGPU],
        enable_browser_windows: true,
        browser_window_fallback: BrowserWindowFallbackPolicy::InPageOverlay,
        ..BrowserPlatformOptions::default()
    };
    let mut managed_windows = false;
    let mut theme = None;

    if let Some((_, query)) = href.split_once('?') {
        let query = query.split('#').next().unwrap_or(query);
        for pair in query.split('&') {
            let Some((raw_key, raw_val)) = pair.split_once('=') else {
                continue;
            };
            let key = raw_key.trim().to_ascii_lowercase();
            let val = raw_val.trim();
            match key.as_str() {
                "managedwindows" => {
                    managed_windows = val.eq_ignore_ascii_case("true") || val == "1";
                }
                "browserwindows" => {
                    options.enable_browser_windows =
                        !(val.eq_ignore_ascii_case("false") || val == "0");
                }
                "fallback" => {
                    if val.eq_ignore_ascii_case("cancel") {
                        options.browser_window_fallback = BrowserWindowFallbackPolicy::Cancel;
                    } else {
                        options.browser_window_fallback =
                            BrowserWindowFallbackPolicy::InPageOverlay;
                    }
                }
                "themevariant" | "theme" => {
                    if val.eq_ignore_ascii_case("dark") {
                        theme = Some(ThemeVariant::dark());
                    } else if val.eq_ignore_ascii_case("light") {
                        theme = Some(ThemeVariant::light());
                    }
                }
                _ => {}
            }
        }
    }

    ParsedQuery {
        options,
        managed_windows,
        theme,
    }
}

fn json_string(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for ch in value.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

#[cfg(not(target_os = "emscripten"))]
fn main() {}

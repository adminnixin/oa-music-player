mod audio;
mod commands;
mod error;
mod library;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod regression;

use parking_lot::Mutex;
use std::sync::{mpsc, Arc};
use std::time::Duration;
use tauri::{Emitter, Manager};

use audio::analysis::Subscribers;
use audio::engine::{Emitter as SnapshotEmitter, Engine, EngineSettings, Persister};
use library::Store;

pub struct AppState {
    pub engine: Engine,
    pub store: Arc<Store>,
    pub subs: Subscribers,
    pub settings_saver: SettingsSaver,
}

/// Writes engine settings on its own thread. The engine thread only drops the latest
/// snapshot here and never waits on the disk; bursts (a volume drag) coalesce into one
/// write once changes pause. `flush` writes anything pending synchronously (on exit).
#[derive(Clone)]
pub struct SettingsSaver {
    pending: Arc<Mutex<Option<EngineSettings>>>,
    wake: mpsc::Sender<()>,
    store: Arc<Store>,
    flush_lock: Arc<Mutex<()>>,
}

impl SettingsSaver {
    const QUIET: Duration = Duration::from_millis(400);

    fn spawn(store: Arc<Store>) -> Self {
        let (wake, rx) = mpsc::channel::<()>();
        let saver = Self { pending: Default::default(), wake, store, flush_lock: Default::default() };
        let worker = saver.clone();
        std::thread::Builder::new()
            .name("settings-saver".into())
            .spawn(move || {
                while rx.recv().is_ok() {
                    // Wait until the burst of changes goes quiet, then write the latest.
                    while rx.recv_timeout(Self::QUIET).is_ok() {}
                    worker.flush();
                }
            })
            .expect("spawn settings saver");
        saver
    }

    fn submit(&self, s: &EngineSettings) {
        *self.pending.lock() = Some(s.clone());
        let _ = self.wake.send(());
    }

    pub fn flush(&self) {
        // Serialize the worker and exit flush, but never hold pending during I/O.
        let _writing = self.flush_lock.lock();
        let snapshot = { self.pending.lock().take() };
        if let Some(s) = snapshot {
            if let Err(e) = self.store.save_settings(&s) {
                eprintln!("[store] saving settings failed: {e:#}");
            }
        }
    }
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(test)]
mod saver_tests {
    use super::*;
    #[test]
    fn settings_submit_never_waits_for_an_in_progress_disk_write() {
        let store = Arc::new(Store::load(crate::tests::tmp("settings-lock-regression")));
        let disk_busy = store.hold_disk_write();
        let (wake, _rx) = mpsc::channel();
        let saver = SettingsSaver { pending: Default::default(), wake, store: store.clone(), flush_lock: Default::default() };
        saver.submit(&EngineSettings::default());
        let flushing = saver.clone();
        let worker = std::thread::spawn(move || flushing.flush());
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        loop {
            if saver.pending.try_lock().is_some_and(|p| p.is_none()) { break; }
            assert!(std::time::Instant::now() < deadline, "pending lock held during disk I/O");
            std::thread::yield_now();
        }
        let mut next = EngineSettings::default(); next.volume = 0.33;
        saver.submit(&next);
        assert_eq!(saver.pending.lock().as_ref().unwrap().volume, 0.33);
        drop(disk_busy); worker.join().unwrap(); saver.flush();
        assert_eq!(store.load_settings::<EngineSettings>().volume, 0.33);
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        // Cover art is served over a custom protocol so the webview can cache it and
        // large embedded images never travel through JSON IPC.
        .register_asynchronous_uri_scheme_protocol("art", |_ctx, request, responder| {
            let raw = request.uri().path().trim_start_matches('/').to_string();
            std::thread::spawn(move || {
                let path = percent_decode(&raw);
                let resp = match library::meta::artwork(std::path::Path::new(&path)) {
                    Some((data, mime)) => tauri::http::Response::builder()
                        .header("Content-Type", mime)
                        .header("Cache-Control", "max-age=86400")
                        .header("Access-Control-Allow-Origin", "*")
                        .body(data),
                    None => tauri::http::Response::builder()
                        .status(404)
                        .header("Access-Control-Allow-Origin", "*")
                        .body(Vec::new()),
                };
                responder.respond(resp.unwrap());
            });
        })
        .setup(|app| {
            let dir = app.path().app_data_dir()?;
            let store = Arc::new(Store::load(dir));
            let repair = store.clone();
            std::thread::spawn(move || repair.repair_durations());
            let settings: EngineSettings = store.load_settings();

            let handle = app.handle().clone();
            let emit: SnapshotEmitter = Arc::new(move |snap| {
                let _ = handle.emit("player://state", snap);
            });
            let settings_saver = SettingsSaver::spawn(store.clone());
            let saver = settings_saver.clone();
            let persist: Persister = Arc::new(move |s| saver.submit(s));

            let engine = Engine::new(settings, emit, persist);
            let subs: Subscribers = Default::default();
            audio::analysis::spawn(engine.shared.clone(), subs.clone());
            app.manage(AppState { engine, store, subs, settings_saver });

            if let Some(w) = app.get_webview_window("main") {
                commands::apply_effect(&w, "mica");
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::library_get,
            commands::library_add_folder,
            commands::library_remove_folder,
            commands::library_rescan,
            commands::scan_paths,
            commands::playlists_get,
            commands::playlists_edit,
            commands::get_lyrics,
            commands::player_state,
            commands::player_play_tracks,
            commands::player_enqueue,
            commands::player_play_qid,
            commands::player_play,
            commands::player_pause,
            commands::player_toggle,
            commands::player_stop,
            commands::player_next,
            commands::player_prev,
            commands::player_seek,
            commands::player_scrub,
            commands::player_set_volume,
            commands::player_set_speed,
            commands::player_set_shuffle,
            commands::player_set_repeat,
            commands::player_set_crossfade,
            commands::queue_remove,
            commands::queue_move,
            commands::queue_clear,
            commands::dsp_patch,
            commands::output_devices,
            commands::output_set,
            commands::subscribe_analysis,
            commands::window_effect,
            commands::open_panel,
        ])
        .build(tauri::generate_context!())
        .expect("error while building OA Music Player")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                app.state::<AppState>().settings_saver.flush();
            }
        });
}

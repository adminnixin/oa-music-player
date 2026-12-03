//! Tauri command surface. Player commands are fire-and-forget messages to the engine
//! thread; state comes back through the `player://state` event and the analysis channel.

use std::path::PathBuf;
use tauri::ipc::Channel;
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

use crate::audio::analysis::AnalysisFrame;
use crate::audio::dsp::{DspAck, DspPatch};
use crate::audio::engine::{Cmd, PlayerSnapshot};
use crate::audio::output::{self, DeviceInfo, OutputConfig};
use crate::audio::queue::Repeat;
use crate::library::lyrics::{self, Lyrics};
use crate::library::{self, LibraryData, PlaylistEdit, PlaylistSnapshot, Track};
use crate::AppState;
use crate::error::AppError;

type CmdResult<T> = Result<T, AppError>;

fn err<E: std::fmt::Display>(e: E) -> AppError {
    AppError::new("operation_failed", e.to_string())
}

/// anyhow error with its causes ("replacing …: Access is denied").
fn err_chain(e: anyhow::Error) -> AppError {
    let detail = format!("{e:#}");
    let code = ["scan_failed", "playlist_missing", "playlist_entry_missing", "playlist_invalid_entry"]
        .into_iter().find(|code| detail.contains(code)).unwrap_or("save_failed");
    AppError::new(code, detail)
}

// ── library ──
//
// Every successful change is broadcast (`library://changed`, `playlists://changed`) so the
// main window and detached panels stay in sync instead of overwriting each other.

fn broadcast_library(app: &AppHandle, lib: &LibraryData) {
    let _ = app.emit("library://changed", lib);
}

#[tauri::command]
pub fn library_get(state: State<'_, AppState>) -> LibraryData {
    state.store.library.read().clone()
}

#[tauri::command]
pub async fn library_add_folder(app: AppHandle, state: State<'_, AppState>, folder: String) -> CmdResult<LibraryData> {
    let store = state.store.clone();
    let lib = tauri::async_runtime::spawn_blocking(move || store.add_folder(&PathBuf::from(folder)))
        .await
        .map_err(err)?
        .map_err(err_chain)?;
    broadcast_library(&app, &lib);
    Ok(lib)
}

#[tauri::command]
pub async fn library_remove_folder(app: AppHandle, state: State<'_, AppState>, folder: String) -> CmdResult<LibraryData> {
    let store = state.store.clone();
    let lib = tauri::async_runtime::spawn_blocking(move || store.remove_folder(&folder))
        .await
        .map_err(err)?
        .map_err(err_chain)?;
    broadcast_library(&app, &lib);
    Ok(lib)
}

#[tauri::command]
pub async fn library_rescan(app: AppHandle, state: State<'_, AppState>) -> CmdResult<LibraryData> {
    let store = state.store.clone();
    let lib = tauri::async_runtime::spawn_blocking(move || store.rescan())
    .await
    .map_err(err)?
    .map_err(err_chain)?;
    broadcast_library(&app, &lib);
    Ok(lib)
}

/// Files/folders dropped onto the window (not added to the library).
#[tauri::command]
pub async fn scan_paths(paths: Vec<String>) -> CmdResult<Vec<Track>> {
    tauri::async_runtime::spawn_blocking(move || {
        let paths: Vec<PathBuf> = paths.into_iter().map(PathBuf::from).collect();
        library::scan(&paths)
    })
    .await
    .map_err(err)?
    .map_err(err_chain)
}

#[tauri::command]
pub fn playlists_get(state: State<'_, AppState>) -> PlaylistSnapshot {
    state.store.playlist_snapshot()
}

#[tauri::command]
pub async fn playlists_edit(app: AppHandle, state: State<'_, AppState>, edit: PlaylistEdit) -> CmdResult<PlaylistSnapshot> {
    let store = state.store.clone();
    let saved = tauri::async_runtime::spawn_blocking(move || store.edit_playlist(edit))
    .await
    .map_err(err)?
    .map_err(err_chain)?;
    let _ = app.emit("playlists://changed", &saved);
    Ok(saved)
}

#[tauri::command]
pub async fn get_lyrics(track: Track) -> CmdResult<Option<Lyrics>> {
    tauri::async_runtime::spawn_blocking(move || lyrics::load(&track)).await.map_err(err)
}

// ── player ──

#[tauri::command]
pub fn player_state(state: State<'_, AppState>) -> Option<PlayerSnapshot> {
    state.engine.snapshot()
}

#[tauri::command]
pub fn player_play_tracks(state: State<'_, AppState>, tracks: Vec<Track>, start: usize) {
    state.engine.send(Cmd::PlayTracks { tracks, start });
}

#[tauri::command]
pub fn player_enqueue(state: State<'_, AppState>, tracks: Vec<Track>, next: bool) {
    state.engine.send(Cmd::Enqueue { tracks, next });
}

#[tauri::command]
pub fn player_play_qid(state: State<'_, AppState>, qid: u64) {
    state.engine.send(Cmd::PlayQid(qid));
}

#[tauri::command]
pub fn player_play(state: State<'_, AppState>) {
    state.engine.send(Cmd::Play);
}

#[tauri::command]
pub fn player_pause(state: State<'_, AppState>) {
    state.engine.send(Cmd::Pause);
}

#[tauri::command]
pub fn player_toggle(state: State<'_, AppState>) {
    state.engine.send(Cmd::Toggle);
}

#[tauri::command]
pub fn player_stop(state: State<'_, AppState>) {
    state.engine.send(Cmd::Stop);
}

#[tauri::command]
pub fn player_next(state: State<'_, AppState>) {
    state.engine.send(Cmd::Next);
}

#[tauri::command]
pub fn player_prev(state: State<'_, AppState>) {
    state.engine.send(Cmd::Prev);
}

#[tauri::command]
pub fn player_seek(state: State<'_, AppState>, pos: f64) {
    state.engine.send(Cmd::Seek(pos));
}

#[tauri::command]
pub fn player_scrub(state: State<'_, AppState>, pos: f64, active: bool) {
    state.engine.send(Cmd::Scrub { pos, active });
}

#[tauri::command]
pub fn player_set_volume(state: State<'_, AppState>, volume: f32) {
    state.engine.send(Cmd::SetVolume(volume));
}

#[tauri::command]
pub fn player_set_speed(state: State<'_, AppState>, speed: f64) {
    state.engine.send(Cmd::SetSpeed(speed));
}

#[tauri::command]
pub fn player_set_shuffle(state: State<'_, AppState>, shuffle: bool) {
    state.engine.send(Cmd::SetShuffle(shuffle));
}

#[tauri::command]
pub fn player_set_repeat(state: State<'_, AppState>, repeat: Repeat) {
    state.engine.send(Cmd::SetRepeat(repeat));
}

#[tauri::command]
pub fn player_set_crossfade(state: State<'_, AppState>, secs: f64, skip_same_album: bool) {
    state.engine.send(Cmd::SetCrossfade { secs, skip_same_album });
}

#[tauri::command]
pub fn queue_remove(state: State<'_, AppState>, qid: u64) {
    state.engine.send(Cmd::QueueRemove(qid));
}

#[tauri::command]
pub fn queue_move(state: State<'_, AppState>, from: usize, to: usize) {
    state.engine.send(Cmd::QueueMove { from, to });
}

#[tauri::command]
pub fn queue_clear(state: State<'_, AppState>) {
    state.engine.send(Cmd::QueueClear);
}

#[tauri::command]
pub async fn dsp_patch(state: State<'_, AppState>, patch: DspPatch) -> CmdResult<DspAck> {
    let (tx, rx) = crossbeam_channel::bounded(1);
    state.engine.send(Cmd::PatchDsp(patch, tx));
    tauri::async_runtime::spawn_blocking(move || rx.recv_timeout(std::time::Duration::from_secs(10)))
        .await.map_err(err)?.map_err(err)
}

#[tauri::command]
pub async fn output_devices() -> CmdResult<Vec<DeviceInfo>> {
    tauri::async_runtime::spawn_blocking(output::list_devices).await.map_err(err)
}

#[tauri::command]
pub fn output_set(state: State<'_, AppState>, config: OutputConfig) {
    state.engine.send(Cmd::SetOutput(config));
}

/// Each window (main + detached panels) registers its own 60 fps analysis stream.
#[tauri::command]
pub fn subscribe_analysis(state: State<'_, AppState>, channel: Channel<AnalysisFrame>) {
    state.subs.lock().push(channel);
}

// ── windows ──

pub fn apply_effect(window: &WebviewWindow, effect: &str) {
    #[cfg(target_os = "windows")]
    {
        use window_vibrancy::*;
        let _ = clear_mica(window);
        let _ = clear_acrylic(window);
        let _ = clear_tabbed(window);
        let _ = clear_blur(window);
        let _ = match effect {
            "mica" => apply_mica(window, Some(true)),
            "tabbed" => apply_tabbed(window, Some(true)),
            "acrylic" => apply_acrylic(window, Some((18, 18, 22, 90))),
            "blur" => apply_blur(window, Some((18, 18, 22, 90))),
            _ => Ok(()),
        };
    }
    #[cfg(target_os = "macos")]
    {
        use window_vibrancy::*;
        let _ = clear_vibrancy(window);
        if effect != "none" {
            let _ = apply_vibrancy(window, NSVisualEffectMaterial::HudWindow, None, Some(14.0));
        }
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    let _ = (window, effect);
}

#[tauri::command]
pub fn window_effect(window: WebviewWindow, effect: String) {
    apply_effect(&window, &effect);
}

/// Detach a Pro panel into its own always-on-top window.
#[tauri::command]
pub fn open_panel(app: AppHandle, panel: String) -> CmdResult<()> {
    let label = format!("panel-{panel}");
    if let Some(w) = app.get_webview_window(&label) {
        let _ = w.set_focus();
        return Ok(());
    }
    let url = WebviewUrl::App(format!("index.html?panel={panel}").into());
    let w = WebviewWindowBuilder::new(&app, &label, url)
        .title(format!("OA - {panel}"))
        .inner_size(560.0, 360.0)
        .min_inner_size(280.0, 180.0)
        .transparent(true)
        .decorations(false)
        .always_on_top(true)
        .build()
        .map_err(err)?;
    apply_effect(&w, "acrylic");
    Ok(())
}

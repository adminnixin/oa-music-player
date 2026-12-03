//! Library: folder scanning (parallel), CUE expansion, persistence of library/playlists.

pub mod cue;
pub mod lyrics;
pub mod meta;
pub mod text;

use anyhow::{bail, Context, Result};
use parking_lot::{Mutex, RwLock};
use rayon::prelude::*;
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use walkdir::WalkDir;

pub const AUDIO_EXTS: &[&str] = &[
    "flac", "wav", "wave", "aif", "aiff", "aifc", "mp3", "m4a", "mp4", "m4b", "aac", "ogg", "oga",
    "mka", "caf", "dsf",
];

pub fn is_audio(p: &Path) -> bool {
    p.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| AUDIO_EXTS.contains(&e.to_ascii_lowercase().as_str()))
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Track {
    pub id: String,
    pub path: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub album_artist: String,
    pub track_no: Option<u32>,
    pub disc_no: Option<u32>,
    pub year: Option<u32>,
    pub genre: Option<String>,
    pub duration: f64,
    pub sample_rate: u32,
    pub bit_depth: Option<u8>,
    pub channels: u8,
    pub format: String,
    pub bitrate: Option<u32>,
    /// Start offset inside `path` (CUE tracks), seconds.
    pub start: f64,
    /// End offset inside `path` (CUE tracks), seconds. None = end of file.
    pub end: Option<f64>,
    /// CUE sheet this track came from (path, or "embedded").
    pub cue: Option<String>,
    pub has_cover: bool,
}

fn cue_to_tracks(sheet: &cue::CueSheet, audio: &Path, base: &Track, cue_ref: &str, file_idx: usize) -> Vec<Track> {
    let Some(f) = sheet.files.get(file_idx) else { return vec![] };
    // Reject a malformed sheet as a whole so the intact audio remains importable.
    let mut numbers = HashSet::new();
    if f.tracks.iter().any(|t| !t.has_index || t.number == 0 || !numbers.insert(t.number)
        || !t.start.is_finite() || t.start < 0.0 || (base.duration > 0.0 && t.start >= base.duration))
        || f.tracks.windows(2).any(|w| w[0].start >= w[1].start)
    {
        return vec![];
    }
    let year = sheet.date.as_deref().and_then(|d| d.get(..4)).and_then(|y| y.parse().ok()).or(base.year);
    let album_artist = sheet.performer.clone().unwrap_or_else(|| base.album_artist.clone());
    f.tracks
        .iter()
        .enumerate()
        .map(|(i, ct)| {
            let end = f.tracks.get(i + 1).map(|n| n.start);
            let duration = (end.unwrap_or(base.duration) - ct.start).max(0.0);
            Track {
                id: format!("{}#{}", audio.to_string_lossy(), ct.number),
                path: audio.to_string_lossy().into_owned(),
                title: ct.title.clone().unwrap_or_else(|| format!("Track {:02}", ct.number)),
                artist: ct.performer.clone().unwrap_or_else(|| album_artist.clone()),
                album: sheet.title.clone().unwrap_or_else(|| base.album.clone()),
                album_artist: album_artist.clone(),
                track_no: Some(ct.number),
                disc_no: base.disc_no,
                year,
                genre: sheet.genre.clone().or_else(|| base.genre.clone()),
                duration,
                start: ct.start,
                end,
                cue: Some(cue_ref.to_string()),
                ..base.clone()
            }
        })
        .collect()
}

/// Expand a .cue file. Returns the virtual tracks and the audio files they consume.
pub fn read_cue(cue_path: &Path) -> Result<(Vec<Track>, Vec<PathBuf>)> {
    let sheet = cue::parse(&text::decode(&std::fs::read(cue_path)?));
    let mut tracks = vec![];
    let mut consumed = vec![];
    for (i, f) in sheet.files.iter().enumerate() {
        let Some(audio) = cue::resolve_file(cue_path, &f.name) else { continue };
        let Ok(base) = meta::read_track(&audio) else { continue };
        let expanded = cue_to_tracks(&sheet, &audio, &base, &cue_path.to_string_lossy(), i);
        if !expanded.is_empty() {
            tracks.extend(expanded);
            consumed.push(audio);
        }
    }
    Ok((tracks, consumed))
}

/// Read one audio file; images with an embedded CUESHEET expand into several tracks.
pub fn read_file(path: &Path) -> Vec<Track> {
    let Ok(base) = meta::read_track(path) else { return vec![] };
    if let Some(text) = meta::embedded_cuesheet(path) {
        let sheet = cue::parse(&text);
        let tracks = cue_to_tracks(&sheet, path, &base, "embedded", 0);
        if tracks.len() > 1 {
            return tracks;
        }
    }
    vec![base]
}

fn sort_tracks(tracks: &mut [Track]) {
    tracks.sort_by(|a, b| {
        a.album_artist
            .to_lowercase()
            .cmp(&b.album_artist.to_lowercase())
            .then_with(|| a.album.to_lowercase().cmp(&b.album.to_lowercase()))
            .then(a.disc_no.unwrap_or(1).cmp(&b.disc_no.unwrap_or(1)))
            .then(a.track_no.unwrap_or(0).cmp(&b.track_no.unwrap_or(0)))
            .then_with(|| a.path.cmp(&b.path))
            .then(a.start.total_cmp(&b.start))
    });
}

/// Scan files and/or folders recursively.
pub fn scan(paths: &[PathBuf]) -> Result<Vec<Track>> {
    let mut files = vec![];
    for p in paths {
        let metadata = std::fs::metadata(p).with_context(|| format!("scan_failed: {}", p.display()))?;
        if metadata.is_dir() {
            for entry in WalkDir::new(p).follow_links(true) {
                let entry = entry.with_context(|| format!("scan_failed: {}", p.display()))?;
                if entry.file_type().is_file() { files.push(entry.into_path()); }
            }
        } else if metadata.is_file() {
            files.push(p.clone());
        }
    }
    let is_cue = |p: &PathBuf| p.extension().is_some_and(|e| e.eq_ignore_ascii_case("cue"));
    let cue_results: Vec<(Vec<Track>, Vec<PathBuf>)> = files.par_iter().filter(|p| is_cue(p))
        .map(|p| read_cue(p).with_context(|| format!("scan_failed: {}", p.display())))
        .collect::<Result<_>>()?;
    let mut consumed = HashSet::new();
    let mut tracks = vec![];
    for (t, c) in cue_results {
        tracks.extend(t);
        consumed.extend(c);
    }
    let singles: Vec<Vec<Track>> = files
        .par_iter()
        .filter(|p| is_audio(p) && !consumed.contains(*p))
        .map(|p| {
            // A decoder/metadata failure is not an empty directory. Fail the scan
            // before replacing any index, including transient offline-file errors.
            let tracks = read_file(p);
            if tracks.is_empty() { bail!("scan_failed: {}", p.display()); }
            Ok(tracks)
        })
        .collect::<Result<_>>()?;
    tracks.extend(singles.into_iter().flatten());
    // Overlapping inputs (a folder plus a file inside it) would otherwise list files twice.
    dedupe(&mut tracks);
    sort_tracks(&mut tracks);
    Ok(tracks)
}

#[derive(Serialize, Deserialize, Default, Clone)]
#[serde(rename_all = "camelCase", default)]
pub struct LibraryData {
    pub revision: u64,
    pub folders: Vec<String>,
    pub tracks: Vec<Track>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Playlist {
    pub id: String,
    pub name: String,
    pub tracks: Vec<Track>,
    #[serde(default)]
    pub entry_ids: Vec<String>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PlaylistSnapshot {
    pub revision: u64,
    pub playlists: Vec<Playlist>,
}

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PlaylistEntry {
    pub id: String,
    pub track: Track,
}

#[derive(Deserialize, Clone)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum PlaylistEdit {
    Create { id: String, name: String, entries: Vec<PlaylistEntry> },
    Rename { id: String, name: String },
    Delete { id: String },
    AddTracks { id: String, entries: Vec<PlaylistEntry> },
    RemoveTrack { id: String, entry_id: String },
    MoveTrack { id: String, entry_id: String, before_entry_id: Option<String> },
}

impl Playlist {
    fn repair_entry_ids(&mut self) {
        let mut seen = HashSet::new();
        self.entry_ids.truncate(self.tracks.len());
        for i in 0..self.tracks.len() {
            if self.entry_ids.get(i).is_some_and(|id| !id.is_empty() && seen.insert(id.clone())) { continue; }
            let mut id = format!("legacy:{}:{i}", self.id);
            while !seen.insert(id.clone()) { id.push('_'); }
            if i < self.entry_ids.len() { self.entry_ids[i] = id; } else { self.entry_ids.push(id); }
        }
    }

    fn append(&mut self, entries: Vec<PlaylistEntry>) -> Result<()> {
        for entry in entries {
            if entry.id.is_empty() { bail!("playlist_invalid_entry"); }
            // Retrying an acknowledged-late operation must not duplicate entries.
            if self.entry_ids.contains(&entry.id) { continue; }
            self.entry_ids.push(entry.id);
            self.tracks.push(entry.track);
        }
        Ok(())
    }
}

pub struct Store {
    dir: PathBuf,
    pub library: RwLock<LibraryData>,
    pub playlists: RwLock<Vec<Playlist>>,
    playlist_revision: AtomicU64,
    library_edit: Mutex<()>,
    /// Serializes writes so two saves never race on the same temp file.
    write_lock: Mutex<()>,
}

/// Load a JSON file. A missing file yields the default; an unreadable one is moved aside
/// (`name.corrupt-<unix>.json`) so the next save can't silently overwrite the user's data.
fn load_json<T: DeserializeOwned + Default>(path: &Path) -> T {
    let Ok(bytes) = std::fs::read(path) else { return T::default() };
    match serde_json::from_slice(&bytes) {
        Ok(v) => v,
        Err(e) => {
            let ts = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("data");
            let backup = path.with_file_name(format!("{stem}.corrupt-{ts}.json"));
            eprintln!("[store] {} is unreadable ({e}); moved to {}", path.display(), backup.display());
            let _ = std::fs::rename(path, &backup);
            T::default()
        }
    }
}

fn save_json<T: Serialize>(path: &Path, v: &T) -> Result<()> {
    let data = serde_json::to_vec(v)?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, data).with_context(|| format!("writing {}", tmp.display()))?;
    std::fs::rename(&tmp, path).with_context(|| format!("replacing {}", path.display()))?;
    Ok(())
}

/// Comparable form of a path: unified separators, no trailing separator, and
/// case-folded on Windows (where the file system is case-insensitive).
fn norm_path(p: &str) -> String {
    let s = if cfg!(windows) { p.replace('/', "\\").to_lowercase() } else { p.to_string() };
    s.trim_end_matches(std::path::MAIN_SEPARATOR).to_string()
}

/// True when `path` is `folder` itself or lies inside it, compared by whole path
/// components: `C:\Music2\a.flac` is *not* inside `C:\Music`.
pub fn path_in_folder(path: &str, folder: &str) -> bool {
    let (p, f) = (norm_path(path), norm_path(folder));
    p == f || p.strip_prefix(&f).is_some_and(|rest| rest.starts_with(std::path::MAIN_SEPARATOR))
}

/// Drop duplicate tracks (same file imported twice, e.g. via different letter case),
/// keeping the first. CUE tracks share a path but have distinct ids, so they survive.
fn dedupe(tracks: &mut Vec<Track>) {
    let mut seen = HashSet::new();
    tracks.retain(|t| seen.insert(norm_path(&t.id)));
}

impl Store {
    #[cfg(test)]
    pub(crate) fn hold_disk_write(&self) -> parking_lot::MutexGuard<'_, ()> { self.write_lock.lock() }
    pub fn load(dir: PathBuf) -> Self {
        let _ = std::fs::create_dir_all(&dir);
        let mut playlists: Vec<Playlist> = load_json(&dir.join("playlists.json"));
        for playlist in &mut playlists { playlist.repair_entry_ids(); }
        Self {
            library: RwLock::new(load_json(&dir.join("library.json"))),
            playlists: RwLock::new(playlists),
            playlist_revision: AtomicU64::new(0),
            library_edit: Mutex::new(()),
            dir,
            write_lock: Mutex::new(()),
        }
    }

    fn save<T: Serialize>(&self, name: &str, v: &T) -> Result<()> {
        let _guard = self.write_lock.lock();
        save_json(&self.dir.join(name), v)
    }

    pub fn save_library(&self) -> Result<()> {
        let _edit = self.library_edit.lock();
        let snapshot = self.library.read().clone();
        self.save("library.json", &snapshot)
    }

    pub fn save_playlists(&self) -> Result<()> {
        let snapshot = self.playlists.read();
        self.save("playlists.json", &*snapshot)
    }

    pub fn playlist_snapshot(&self) -> PlaylistSnapshot {
        let playlists = self.playlists.read();
        PlaylistSnapshot { revision: self.playlist_revision.load(Ordering::Relaxed), playlists: playlists.clone() }
    }

    pub fn edit_playlist(&self, edit: PlaylistEdit) -> Result<PlaylistSnapshot> {
        let mut current = self.playlists.write();
        let mut next = current.clone();
        match edit {
            PlaylistEdit::Create { id, name, entries } => {
                if !next.iter().any(|p| p.id == id) {
                    let mut playlist = Playlist { id, name, tracks: vec![], entry_ids: vec![] };
                    playlist.append(entries)?;
                    next.push(playlist);
                }
            }
            PlaylistEdit::Delete { id } => next.retain(|p| p.id != id),
            other => {
                let id = match &other {
                    PlaylistEdit::Rename { id, .. } | PlaylistEdit::AddTracks { id, .. }
                    | PlaylistEdit::RemoveTrack { id, .. } | PlaylistEdit::MoveTrack { id, .. } => id,
                    _ => unreachable!(),
                };
                let p = next.iter_mut().find(|p| &p.id == id).context("playlist_missing")?;
                match other {
                    PlaylistEdit::Rename { name, .. } => p.name = name,
                    PlaylistEdit::AddTracks { entries, .. } => p.append(entries)?,
                    PlaylistEdit::RemoveTrack { entry_id, .. } => {
                        if let Some(i) = p.entry_ids.iter().position(|e| *e == entry_id) {
                            p.entry_ids.remove(i); p.tracks.remove(i);
                        }
                    }
                    PlaylistEdit::MoveTrack { entry_id, before_entry_id, .. } => {
                        if before_entry_id.as_ref() != Some(&entry_id) {
                            let from = p.entry_ids.iter().position(|e| *e == entry_id).context("playlist_entry_missing")?;
                            if let Some(before) = &before_entry_id {
                                if !p.entry_ids.contains(before) { bail!("playlist_entry_missing"); }
                            }
                            let track = p.tracks.remove(from);
                            p.entry_ids.remove(from);
                            let to = before_entry_id.and_then(|b| p.entry_ids.iter().position(|e| *e == b)).unwrap_or(p.tracks.len());
                            p.tracks.insert(to, track); p.entry_ids.insert(to, entry_id);
                        }
                    }
                    _ => unreachable!(),
                }
            }
        }
        self.save("playlists.json", &next)?;
        *current = next;
        let revision = self.playlist_revision.fetch_add(1, Ordering::Relaxed) + 1;
        Ok(PlaylistSnapshot { revision, playlists: current.clone() })
    }

    fn commit_library(&self, mut next: LibraryData) -> Result<LibraryData> {
        next.revision += 1;
        self.save("library.json", &next)?;
        *self.library.write() = next.clone();
        Ok(next)
    }

    pub fn load_settings<T: DeserializeOwned + Default>(&self) -> T {
        load_json(&self.dir.join("settings.json"))
    }

    pub fn save_settings<T: Serialize>(&self, v: &T) -> Result<()> {
        self.save("settings.json", v)
    }

    /// Rescan a folder and merge it into the library (replacing its previous tracks).
    /// A folder inside an already-imported one is rescanned but not listed twice; a
    /// folder that contains imported ones absorbs them.
    pub fn add_folder(&self, folder: &Path) -> Result<LibraryData> {
        let _edit = self.library_edit.lock();
        let found = scan(&[folder.to_path_buf()])?;
        let prefix = folder.to_string_lossy().into_owned();
        let mut lib = self.library.read().clone();
        if !lib.folders.iter().any(|f| path_in_folder(&prefix, f)) {
            lib.folders.retain(|f| !path_in_folder(f, &prefix));
            lib.folders.push(prefix.clone());
        }
        lib.tracks.retain(|t| !path_in_folder(&t.path, &prefix));
        lib.tracks.extend(found);
        dedupe(&mut lib.tracks);
        sort_tracks(&mut lib.tracks);
        self.commit_library(lib)
    }

    pub fn rescan(&self) -> Result<LibraryData> {
        let _edit = self.library_edit.lock();
        let mut next = self.library.read().clone();
        let paths = next.folders.iter().map(PathBuf::from).collect::<Vec<_>>();
        next.tracks = scan(&paths)?;
        self.commit_library(next)
    }

    /// Re-read tracks whose duration is unknown (older library files) and save.
    pub fn repair_durations(&self) {
        let _edit = self.library_edit.lock();
        let broken: Vec<(usize, PathBuf)> = self
            .library
            .read()
            .tracks
            .iter()
            .enumerate()
            .filter(|(_, t)| t.duration <= 0.0 && t.cue.is_none())
            .map(|(i, t)| (i, PathBuf::from(&t.path)))
            .collect();
        if broken.is_empty() {
            return;
        }
        let fixed: Vec<(usize, Track)> = broken
            .into_iter()
            .filter_map(|(i, p)| meta::read_track(&p).ok().map(|t| (i, t)))
            .collect();
        let mut lib = self.library.read().clone();
        for (i, t) in fixed {
            if let Some(slot) = lib.tracks.get_mut(i) {
                if slot.path == t.path {
                    *slot = t;
                }
            }
        }
        if let Err(e) = self.commit_library(lib) {
            eprintln!("[store] saving repaired durations failed: {e:#}");
        }
    }

    /// Forget a folder. Only the index changes; files on disk are never touched.
    pub fn remove_folder(&self, folder: &str) -> Result<LibraryData> {
        let _edit = self.library_edit.lock();
        let mut lib = self.library.read().clone();
        lib.folders.retain(|f| f != folder);
        lib.tracks.retain(|t| !path_in_folder(&t.path, folder));
        self.commit_library(lib)
    }
}

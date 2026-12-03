//! CUE sheet parser. Splits single-file album images into virtual tracks on the fly;
//! each track becomes a bounded source (`start`/`end`) over the same audio file.

use std::path::{Path, PathBuf};

#[derive(Debug, Default, Clone)]
pub struct CueTrack {
    pub number: u32,
    pub title: Option<String>,
    pub performer: Option<String>,
    /// INDEX 01 in seconds.
    pub start: f64,
    pub has_index: bool,
}

#[derive(Debug, Default, Clone)]
pub struct CueFile {
    pub name: String,
    pub tracks: Vec<CueTrack>,
}

#[derive(Debug, Default, Clone)]
pub struct CueSheet {
    pub title: Option<String>,
    pub performer: Option<String>,
    pub genre: Option<String>,
    pub date: Option<String>,
    pub files: Vec<CueFile>,
}

/// Splits a line into tokens honouring double quotes.
fn tokens(line: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quoted = false;
    for c in line.chars() {
        match c {
            '"' => quoted = !quoted,
            c if c.is_whitespace() && !quoted => {
                if !cur.is_empty() {
                    out.push(std::mem::take(&mut cur));
                }
            }
            c => cur.push(c),
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

/// "mm:ss:ff" with 75 frames per second.
fn parse_msf(s: &str) -> Option<f64> {
    let p: Vec<&str> = s.split(':').collect();
    if p.len() != 3 {
        return None;
    }
    let m: u32 = p[0].parse().ok()?;
    let sec: u32 = p[1].parse().ok()?;
    let f: u32 = p[2].parse().ok()?;
    (sec < 60 && f < 75).then_some(m as f64 * 60.0 + sec as f64 + f as f64 / 75.0)
}

pub fn parse(text: &str) -> CueSheet {
    let mut sheet = CueSheet::default();
    let mut in_track = false;
    for raw in text.lines() {
        let t = tokens(raw.trim());
        if t.is_empty() {
            continue;
        }
        let rest = |i: usize| t.get(i).cloned();
        match t[0].to_ascii_uppercase().as_str() {
            "FILE" => {
                sheet.files.push(CueFile { name: rest(1).unwrap_or_default(), tracks: vec![] });
                in_track = false;
            }
            "TRACK" => {
                if sheet.files.is_empty() {
                    sheet.files.push(CueFile::default());
                }
                let number = rest(1).and_then(|n| n.parse().ok()).unwrap_or(0);
                sheet.files.last_mut().unwrap().tracks.push(CueTrack { number, ..Default::default() });
                in_track = true;
            }
            "TITLE" => {
                let v = t[1..].join(" ");
                if in_track {
                    if let Some(tr) = sheet.files.last_mut().and_then(|f| f.tracks.last_mut()) {
                        tr.title = Some(v);
                    }
                } else {
                    sheet.title = Some(v);
                }
            }
            "PERFORMER" => {
                let v = t[1..].join(" ");
                if in_track {
                    if let Some(tr) = sheet.files.last_mut().and_then(|f| f.tracks.last_mut()) {
                        tr.performer = Some(v);
                    }
                } else {
                    sheet.performer = Some(v);
                }
            }
            "INDEX" => {
                if rest(1).as_deref() == Some("01") {
                    if let Some(s) = rest(2).and_then(|s| parse_msf(&s)) {
                        if let Some(tr) = sheet.files.last_mut().and_then(|f| f.tracks.last_mut()) {
                            tr.start = s;
                            tr.has_index = true;
                        }
                    }
                }
            }
            "REM" => match rest(1).map(|s| s.to_ascii_uppercase()).as_deref() {
                Some("GENRE") => sheet.genre = Some(t[2..].join(" ")),
                Some("DATE") => sheet.date = rest(2),
                _ => {}
            },
            _ => {}
        }
    }
    sheet
}

/// Resolve a FILE entry. Rippers often reference "Album.wav" while the actual file was
/// later transcoded to FLAC/APE/etc., so fall back to any audio file with the same stem.
pub fn resolve_file(cue_path: &Path, name: &str) -> Option<PathBuf> {
    let dir = cue_path.parent()?;
    let direct = dir.join(name);
    if direct.is_file() {
        return Some(direct);
    }
    let stem = Path::new(name).file_stem()?.to_string_lossy().to_lowercase();
    let cue_stem = cue_path.file_stem()?.to_string_lossy().to_lowercase();
    let mut fallback = None;
    for e in std::fs::read_dir(dir).ok()?.flatten() {
        let p = e.path();
        if !super::is_audio(&p) {
            continue;
        }
        let s = p.file_stem().map(|s| s.to_string_lossy().to_lowercase()).unwrap_or_default();
        if s == stem {
            return Some(p);
        }
        if s == cue_stem {
            fallback = Some(p);
        }
    }
    fallback
}

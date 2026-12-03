//! Lyrics: sidecar .lrc files, embedded USLT / LYRICS / ©lyr tags. Supports standard LRC
//! (`[mm:ss.xx]`), multiple timestamps per line, `[offset:]`, and enhanced word timing
//! (`<mm:ss.xx>`), which drives the per-word kinetic highlight in the UI.

use serde::Serialize;
use std::path::Path;

use super::Track;

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LyricWord {
    pub time: f64,
    pub text: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LyricLine {
    pub time: f64,
    pub text: String,
    pub words: Vec<LyricWord>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Lyrics {
    pub synced: bool,
    pub source: String,
    pub lines: Vec<LyricLine>,
}

fn parse_ts(s: &str) -> Option<f64> {
    let (m, rest) = s.split_once(':')?;
    let m: f64 = m.trim().parse().ok()?;
    let sec: f64 = rest.trim().replace(':', ".").parse().ok()?;
    Some(m * 60.0 + sec)
}

pub fn parse_lrc(text: &str) -> Option<Vec<LyricLine>> {
    let mut offset = 0.0;
    let mut lines = Vec::new();
    for raw in text.lines() {
        let mut rest = raw.trim();
        let mut times = Vec::new();
        while let Some(stripped) = rest.strip_prefix('[') {
            let Some(end) = stripped.find(']') else { break };
            let tag = &stripped[..end];
            if let Some(v) = tag.strip_prefix("offset:") {
                offset = v.trim().parse::<f64>().unwrap_or(0.0) / 1000.0;
            } else if let Some(t) = parse_ts(tag) {
                times.push(t);
            }
            rest = &stripped[end + 1..];
        }
        if times.is_empty() {
            continue;
        }
        // Enhanced LRC word timing: <mm:ss.xx>word <mm:ss.xx>word
        let mut words = Vec::new();
        let mut plain = String::new();
        let mut s = rest;
        while !s.is_empty() {
            if let Some(stripped) = s.strip_prefix('<') {
                if let Some(end) = stripped.find('>') {
                    if let Some(t) = parse_ts(&stripped[..end]) {
                        let after = &stripped[end + 1..];
                        let next = after.find('<').unwrap_or(after.len());
                        let w = &after[..next];
                        if !w.is_empty() {
                            words.push(LyricWord { time: t - offset, text: w.to_string() });
                            plain.push_str(w);
                        }
                        s = &after[next..];
                        continue;
                    }
                }
            }
            let first = s.chars().next().map_or(1, char::len_utf8);
            let next = s[first..].find('<').map(|i| i + first).unwrap_or(s.len());
            plain.push_str(&s[..next]);
            s = &s[next..];
        }
        for t in times {
            lines.push(LyricLine { time: t - offset, text: plain.trim().to_string(), words: words.clone() });
        }
    }
    if lines.is_empty() {
        return None;
    }
    lines.sort_by(|a, b| a.time.total_cmp(&b.time));
    Some(lines)
}

fn from_text(text: &str, source: &str) -> Option<Lyrics> {
    if let Some(lines) = parse_lrc(text) {
        return Some(Lyrics { synced: true, source: source.into(), lines });
    }
    let lines: Vec<LyricLine> = text
        .lines()
        .map(|l| LyricLine { time: -1.0, text: l.trim().to_string(), words: vec![] })
        .collect();
    if lines.iter().all(|l| l.text.is_empty()) {
        return None;
    }
    Some(Lyrics { synced: false, source: source.into(), lines })
}

pub fn load(track: &Track) -> Option<Lyrics> {
    let path = Path::new(&track.path);
    // Sidecar: for CUE tracks try "<NN> <title>.lrc" / "<title>.lrc" next to the image first.
    let dir = path.parent()?;
    let mut candidates = vec![];
    if track.cue.is_some() {
        candidates.push(dir.join(format!("{}.lrc", track.title)));
        if let Some(n) = track.track_no {
            candidates.push(dir.join(format!("{n:02} {}.lrc", track.title)));
            candidates.push(dir.join(format!("{n:02}. {}.lrc", track.title)));
        }
    } else {
        candidates.push(path.with_extension("lrc"));
    }
    for c in candidates {
        if let Ok(bytes) = std::fs::read(&c) {
            if let Some(l) = from_text(&super::text::decode(&bytes), "lrc") {
                return Some(l);
            }
        }
    }
    if track.cue.is_some() {
        return None; // embedded lyrics in a CUE image belong to the whole album
    }
    let text = super::meta::embedded_lyrics(path)?;
    from_text(&text, "embedded")
}

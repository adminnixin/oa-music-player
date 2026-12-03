//! Tag, stream-property, artwork and lyrics extraction.
//! lofty covers ID3v2 / Vorbis comments / MP4 atoms / RIFF INFO / APE; DSF files carry an
//! ID3v2 chunk at the offset given in their header, read with the `id3` crate.

use anyhow::{anyhow, Result};
use lofty::file::TaggedFile;
use lofty::picture::PictureType;
use lofty::prelude::*;
use lofty::probe::Probe;
use lofty::tag::ItemKey;
use std::fs::File;
use std::io::{BufReader, Seek, SeekFrom};
use std::path::Path;

use super::Track;
use crate::audio::dsd;

fn lofty_file(path: &Path) -> Option<TaggedFile> {
    Probe::open(path).ok()?.guess_file_type().ok()?.read().ok()
}

fn ext_of(path: &Path) -> String {
    path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase()
}

fn file_stem(path: &Path) -> String {
    path.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default()
}

/// ALAC vs AAC can only be told apart by the codec inside the MP4 container.
fn mp4_codec(path: &Path) -> Option<&'static str> {
    use std::io::Read;
    use symphonia::core::codecs::{CODEC_TYPE_AAC, CODEC_TYPE_ALAC};
    let mut head = [0u8; 8];
    File::open(path).ok()?.read_exact(&mut head).ok()?;
    if &head[4..8] != b"ftyp" {
        return None;
    }
    let file = File::open(path).ok()?;
    let mss = symphonia::core::io::MediaSourceStream::new(Box::new(file), Default::default());
    let mut hint = symphonia::core::probe::Hint::new();
    hint.with_extension("m4a");
    let probed = symphonia::default::get_probe()
        .format(&hint, mss, &Default::default(), &Default::default())
        .ok()?;
    let codec = probed.format.default_track()?.codec_params.codec;
    if codec == CODEC_TYPE_ALAC {
        Some("ALAC")
    } else if codec == CODEC_TYPE_AAC {
        Some("AAC")
    } else {
        None
    }
}

/// Stream properties straight from the decoder, when tag readers can't help.
fn symphonia_props(path: &Path) -> Option<(f64, u32, Option<u8>, u8)> {
    let file = File::open(path).ok()?;
    let mss = symphonia::core::io::MediaSourceStream::new(Box::new(file), Default::default());
    let mut hint = symphonia::core::probe::Hint::new();
    hint.with_extension(&ext_of(path));
    let probed = symphonia::default::get_probe()
        .format(&hint, mss, &Default::default(), &Default::default())
        .ok()?;
    let p = &probed.format.default_track()?.codec_params;
    let rate = p.sample_rate?;
    let dur = p.n_frames.map(|n| n as f64 / rate as f64).unwrap_or(0.0);
    Some((dur, rate, p.bits_per_sample.map(|b| b as u8), p.channels.map(|c| c.count() as u8).unwrap_or(2)))
}

fn base_track(path: &Path) -> Track {
    let p = path.to_string_lossy().into_owned();
    Track {
        id: p.clone(),
        path: p,
        title: file_stem(path),
        artist: String::new(),
        album: String::new(),
        album_artist: String::new(),
        track_no: None,
        disc_no: None,
        year: None,
        genre: None,
        duration: 0.0,
        sample_rate: 0,
        bit_depth: None,
        channels: 2,
        format: ext_of(path).to_ascii_uppercase(),
        bitrate: None,
        start: 0.0,
        end: None,
        cue: None,
        has_cover: false,
    }
}

fn read_dsf(path: &Path) -> Result<Track> {
    let mut t = base_track(path);
    let mut r = BufReader::new(File::open(path)?);
    let info = dsd::read_header(&mut r)?;
    t.duration = info.duration();
    t.sample_rate = info.dsd_rate;
    t.bit_depth = Some(1);
    t.channels = info.channels as u8;
    t.format = format!("DSD{}", info.dsd_rate / 44100);
    if info.metadata_offset > 0 {
        r.seek(SeekFrom::Start(info.metadata_offset))?;
        if let Ok(tag) = id3::Tag::read_from2(&mut r) {
            use id3::TagLike;
            if let Some(v) = tag.title() {
                t.title = v.to_string();
            }
            t.artist = tag.artist().unwrap_or_default().to_string();
            t.album = tag.album().unwrap_or_default().to_string();
            t.album_artist = tag.album_artist().unwrap_or_default().to_string();
            t.track_no = tag.track();
            t.disc_no = tag.disc();
            t.year = tag.year().map(|y| y as u32);
            t.genre = tag.genre_parsed().map(|g| g.into_owned());
            t.has_cover = tag.pictures().next().is_some();
        }
    }
    Ok(t)
}

pub fn read_track(path: &Path) -> Result<Track> {
    let ext = ext_of(path);
    if ext == "dsf" {
        return read_dsf(path);
    }
    let mut t = base_track(path);
    match lofty_file(path) {
        Some(f) => {
            let props = f.properties();
            t.duration = props.duration().as_secs_f64();
            t.sample_rate = props.sample_rate().unwrap_or(0);
            t.bit_depth = props.bit_depth();
            t.channels = props.channels().unwrap_or(2);
            t.bitrate = props.audio_bitrate();
            if let Some(tag) = f.primary_tag().or_else(|| f.first_tag()) {
                if let Some(v) = tag.title() {
                    if !v.trim().is_empty() {
                        t.title = v.into_owned();
                    }
                }
                t.artist = tag.artist().map(|s| s.into_owned()).unwrap_or_default();
                t.album = tag.album().map(|s| s.into_owned()).unwrap_or_default();
                t.album_artist = tag.get_string(&ItemKey::AlbumArtist).unwrap_or_default().to_string();
                t.track_no = tag.track();
                t.disc_no = tag.disk();
                t.year = tag.year();
                t.genre = tag.genre().map(|s| s.into_owned());
                t.has_cover = !tag.pictures().is_empty();
            }
        }
        None => {
            let (dur, rate, bits, ch) = symphonia_props(path).ok_or_else(|| anyhow!("unreadable file"))?;
            t.duration = dur;
            t.sample_rate = rate;
            t.bit_depth = bits;
            t.channels = ch;
        }
    }
    if t.duration <= 0.0 || t.sample_rate == 0 {
        if let Some((dur, rate, bits, ch)) = symphonia_props(path) {
            if t.duration <= 0.0 {
                t.duration = dur;
            }
            if t.sample_rate == 0 {
                t.sample_rate = rate;
                t.bit_depth = t.bit_depth.or(bits);
                t.channels = ch;
            }
        }
    }
    if t.duration <= 0.0 {
        if let Some(d) = crate::audio::source::scan_duration(path) {
            t.duration = d;
        }
    }
    if let Some(real) = mp4_codec(path) {
        t.format = real.to_string();
    }
    if t.album_artist.is_empty() {
        t.album_artist = t.artist.clone();
    }
    Ok(t)
}

/// A FLAC/APE image can carry its whole CUE sheet in a `CUESHEET` tag.
pub fn embedded_cuesheet(path: &Path) -> Option<String> {
    let f = lofty_file(path)?;
    let tag = f.primary_tag().or_else(|| f.first_tag())?;
    tag.get_string(&ItemKey::Unknown("CUESHEET".into())).map(|s| s.to_string())
}

pub fn embedded_lyrics(path: &Path) -> Option<String> {
    if ext_of(path) == "dsf" {
        let mut r = BufReader::new(File::open(path).ok()?);
        let info = dsd::read_header(&mut r).ok()?;
        r.seek(SeekFrom::Start(info.metadata_offset)).ok()?;
        let tag = id3::Tag::read_from2(&mut r).ok()?;
        return tag.lyrics().next().map(|l| l.text.clone());
    }
    let f = lofty_file(path)?;
    for tag in f.tags() {
        if let Some(l) = tag.get_string(&ItemKey::Lyrics) {
            if !l.trim().is_empty() {
                return Some(l.to_string());
            }
        }
    }
    None
}

fn sniff_mime(data: &[u8]) -> &'static str {
    if data.starts_with(&[0x89, b'P', b'N', b'G']) {
        "image/png"
    } else if data.starts_with(b"RIFF") && data.get(8..12) == Some(b"WEBP") {
        "image/webp"
    } else {
        "image/jpeg"
    }
}

/// Embedded cover (front preferred), else a cover/folder/front image beside the file.
pub fn artwork(path: &Path) -> Option<(Vec<u8>, &'static str)> {
    let embedded: Option<Vec<u8>> = if ext_of(path) == "dsf" {
        (|| {
            let mut r = BufReader::new(File::open(path).ok()?);
            let info = dsd::read_header(&mut r).ok()?;
            r.seek(SeekFrom::Start(info.metadata_offset)).ok()?;
            let tag = id3::Tag::read_from2(&mut r).ok()?;
            let pic = tag
                .pictures()
                .find(|p| p.picture_type == id3::frame::PictureType::CoverFront)
                .or_else(|| tag.pictures().next())?;
            Some(pic.data.clone())
        })()
    } else {
        lofty_file(path).and_then(|f| {
            f.tags().iter().find_map(|tag| {
                let pics = tag.pictures();
                pics.iter()
                    .find(|p| p.pic_type() == PictureType::CoverFront)
                    .or_else(|| pics.first())
                    .map(|p| p.data().to_vec())
            })
        })
    };
    if let Some(d) = embedded {
        let mime = sniff_mime(&d);
        return Some((d, mime));
    }
    let dir = path.parent()?;
    let mut best: Option<(u8, std::path::PathBuf)> = None;
    for e in std::fs::read_dir(dir).ok()?.flatten() {
        let p = e.path();
        let ext = ext_of(&p);
        if !matches!(ext.as_str(), "jpg" | "jpeg" | "png" | "webp") {
            continue;
        }
        let stem = file_stem(&p).to_lowercase();
        let rank = if stem == "cover" || stem == "front" {
            0
        } else if stem == "folder" || stem.starts_with("albumart") {
            1
        } else if stem.contains("cover") || stem.contains("front") {
            2
        } else {
            continue;
        };
        if best.as_ref().map_or(true, |b| rank < b.0) {
            best = Some((rank, p));
        }
    }
    let data = std::fs::read(best?.1).ok()?;
    let mime = sniff_mime(&data);
    Some((data, mime))
}

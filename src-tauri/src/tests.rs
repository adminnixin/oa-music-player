//! Engine-level unit tests using synthetic audio written to temp files.

use std::f64::consts::PI;
use std::io::Write;
use std::path::PathBuf;

use crate::audio::analysis::Loudness;
use crate::audio::dsp::{DspChain, DspSettings, EqBand, FilterKind};
use crate::audio::queue::{Queue, Repeat};
use crate::audio::resample::StreamResampler;
use crate::audio::source;
use crate::audio::stretch::Wsola;
use crate::library::{cue, lyrics, text, Track};

pub(crate) fn tmp(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join("oa-music-tests");
    std::fs::create_dir_all(&dir).unwrap();
    dir.join(name)
}

pub(crate) fn write_wav_i16(path: &PathBuf, rate: u32, frames: &[(i16, i16)]) {
    let data_len = (frames.len() * 4) as u32;
    let mut f = std::fs::File::create(path).unwrap();
    f.write_all(b"RIFF").unwrap();
    f.write_all(&(36 + data_len).to_le_bytes()).unwrap();
    f.write_all(b"WAVEfmt ").unwrap();
    f.write_all(&16u32.to_le_bytes()).unwrap();
    f.write_all(&1u16.to_le_bytes()).unwrap(); // PCM
    f.write_all(&2u16.to_le_bytes()).unwrap();
    f.write_all(&rate.to_le_bytes()).unwrap();
    f.write_all(&(rate * 4).to_le_bytes()).unwrap();
    f.write_all(&4u16.to_le_bytes()).unwrap();
    f.write_all(&16u16.to_le_bytes()).unwrap();
    f.write_all(b"data").unwrap();
    f.write_all(&data_len.to_le_bytes()).unwrap();
    for (l, r) in frames {
        f.write_all(&l.to_le_bytes()).unwrap();
        f.write_all(&r.to_le_bytes()).unwrap();
    }
}

pub(crate) fn track_for(path: &PathBuf) -> Track {
    Track {
        id: path.to_string_lossy().into(),
        path: path.to_string_lossy().into(),
        title: "t".into(),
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
        format: "WAV".into(),
        bitrate: None,
        start: 0.0,
        end: None,
        cue: None,
        has_cover: false,
    }
}

#[test]
fn bounded_source_is_sample_accurate() {
    // Each frame carries its own index, so any off-by-one is visible.
    let path = tmp("ramp.wav");
    let frames: Vec<(i16, i16)> = (0..44100).map(|i| ((i % 30000) as i16, -((i % 30000) as i16))).collect();
    write_wav_i16(&path, 44100, &frames);

    // CUE-style bounds: [0.25 s, 0.5 s)
    let mut src = source::open(&path, 0.25, Some(0.5)).unwrap();
    let mut out = Vec::new();
    while src.read(&mut out, 1000) > 0 {}
    assert_eq!(out.len() / 2, 11025, "bounded track length");
    let v = |s: f32| (s * 32768.0).round() as i32;
    assert_eq!(v(out[0]), 11025, "first frame is exactly INDEX 01");
    assert_eq!(v(out[out.len() - 2]), 22049, "last frame is one before the next track");
    assert_eq!(v(out[1]), -11025);

    // Seek inside the bounded track lands on the exact frame.
    src.seek(0.1).unwrap();
    out.clear();
    src.read(&mut out, 4);
    assert_eq!(v(out[0]), 11025 + 4410);

    // Two adjacent CUE tracks concatenate without losing or duplicating a frame (gapless).
    let mut a = source::open(&path, 0.0, Some(0.25)).unwrap();
    let mut b = source::open(&path, 0.25, None).unwrap();
    let mut all = Vec::new();
    while a.read(&mut all, 777) > 0 {}
    while b.read(&mut all, 777) > 0 {}
    assert_eq!(all.len() / 2, 44100);
    for (i, fr) in all.chunks_exact(2).enumerate() {
        assert_eq!(v(fr[0]), (i % 30000) as i32, "frame {i}");
    }
    let _ = track_for(&path);
}

#[test]
fn resampler_length_and_alignment() {
    let (from, to) = (44100u32, 48000u32);
    let input: Vec<f32> = (0..from as usize)
        .flat_map(|i| {
            let s = (2.0 * PI * 1000.0 * i as f64 / from as f64).sin() as f32 * 0.5;
            [s, s]
        })
        .collect();
    let mut rs = StreamResampler::new(from, to).unwrap();
    let mut out = Vec::new();
    let sizes = [1000usize, 777, 3000, 64, 5000];
    let mut pos = 0;
    let mut k = 0;
    while pos < input.len() {
        let n = (sizes[k % sizes.len()] * 2).min(input.len() - pos);
        rs.push(&input[pos..pos + n], &mut out);
        pos += n;
        k += 1;
    }
    rs.flush(&mut out);
    assert_eq!(out.len() / 2, to as usize, "exactly ratio * input frames");
    // Filter delay is trimmed: output sample k is the input signal at time k/48000.
    for i in (10000..10100).step_by(7) {
        let expect = (2.0 * PI * 1000.0 * i as f64 / to as f64).sin() * 0.5;
        assert!((out[i * 2] as f64 - expect).abs() < 0.01, "sample {i}: {} vs {expect}", out[i * 2]);
    }
}

#[test]
fn wsola_changes_speed_not_pitch() {
    let rate = 44100.0;
    let input: Vec<f32> = (0..(2.0 * rate) as usize)
        .flat_map(|i| {
            let s = (2.0 * PI * 440.0 * i as f64 / rate).sin() as f32 * 0.5;
            [s, s]
        })
        .collect();
    for speed in [2.0, 0.5] {
        let mut w = Wsola::new();
        let mut out = Vec::new();
        for chunk in input.chunks(4096) {
            w.process(chunk, speed, &mut out);
        }
        w.flush(&mut out);
        let secs = out.len() as f64 / 2.0 / rate;
        let want = 2.0 / speed;
        assert!((secs - want).abs() < 0.15 * want, "speed {speed}: {secs:.2}s vs {want:.2}s");
        // Pitch check via zero crossings in a steady middle section.
        let mid = &out[(out.len() / 4) & !1..(out.len() * 3 / 4) & !1];
        let crossings = mid.chunks_exact(2).collect::<Vec<_>>().windows(2).filter(|w| (w[0][0] < 0.0) != (w[1][0] < 0.0)).count();
        let hz = crossings as f64 / 2.0 / (mid.len() as f64 / 2.0 / rate);
        assert!((hz - 440.0).abs() < 15.0, "speed {speed}: pitch {hz:.1} Hz");
    }
}

#[test]
fn dsf_decodes_to_pcm() {
    // Synthesize DSD64 with a 2nd-order delta-sigma modulator: 1 kHz sine at 0.5 amplitude.
    let dsd_rate = 2_822_400u32;
    let bits = dsd_rate as usize / 2; // 0.5 s
    let bytes_per_ch = bits / 8;
    let blocks = bytes_per_ch.div_ceil(4096);
    let mut chans: Vec<Vec<u8>> = vec![vec![0x69; blocks * 4096]; 2];
    for ch in chans.iter_mut() {
        let (mut i1, mut i2, mut y) = (0.0f64, 0.0f64, 0.0f64);
        for n in 0..bits {
            let x = 0.5 * (2.0 * PI * 1000.0 * n as f64 / dsd_rate as f64).sin();
            i1 += x - y;
            i2 += i1 - y;
            y = if i2 >= 0.0 { 1.0 } else { -1.0 };
            if y > 0.0 {
                ch[n / 8] |= 1 << (n % 8);
            } else {
                ch[n / 8] &= !(1 << (n % 8));
            }
        }
    }
    let mut data = Vec::new();
    for b in 0..blocks {
        for ch in &chans {
            data.extend_from_slice(&ch[b * 4096..(b + 1) * 4096]);
        }
    }
    let path = tmp("sine.dsf");
    let mut f = std::fs::File::create(&path).unwrap();
    let total = 28 + 52 + 12 + data.len() as u64;
    f.write_all(b"DSD ").unwrap();
    f.write_all(&28u64.to_le_bytes()).unwrap();
    f.write_all(&total.to_le_bytes()).unwrap();
    f.write_all(&0u64.to_le_bytes()).unwrap();
    f.write_all(b"fmt ").unwrap();
    f.write_all(&52u64.to_le_bytes()).unwrap();
    for v in [1u32, 0, 2, 2, dsd_rate, 1] {
        f.write_all(&v.to_le_bytes()).unwrap();
    }
    f.write_all(&(bits as u64).to_le_bytes()).unwrap();
    f.write_all(&4096u32.to_le_bytes()).unwrap();
    f.write_all(&0u32.to_le_bytes()).unwrap();
    f.write_all(b"data").unwrap();
    f.write_all(&(12 + data.len() as u64).to_le_bytes()).unwrap();
    f.write_all(&data).unwrap();
    drop(f);

    let mut src = source::open(&path, 0.0, None).unwrap();
    assert_eq!(src.sample_rate(), 176_400);
    let mut out = Vec::new();
    while src.read(&mut out, 4096) > 0 {}
    assert_eq!(out.len() / 2, bits / 16);
    let mid: Vec<f32> = out.chunks_exact(2).skip(20000).take(40000).map(|f| f[0]).collect();
    let rms = (mid.iter().map(|v| (v * v) as f64).sum::<f64>() / mid.len() as f64).sqrt();
    assert!((rms - 0.5 / 2f64.sqrt()).abs() < 0.04, "rms {rms}");
}

#[test]
fn loudness_is_calibrated() {
    // BS.1770: a 997 Hz sine at -20 dBFS in both channels reads -20 LUFS.
    let fs = 48000;
    let mut m = Loudness::new(fs);
    let a = 10f64.powf(-20.0 / 20.0);
    for i in 0..fs * 5 {
        let s = (a * (2.0 * PI * 997.0 * i as f64 / fs as f64).sin()) as f32;
        m.push(s, s);
    }
    assert!((m.momentary() + 20.0).abs() < 0.3, "M {}", m.momentary());
    assert!((m.integrated() + 20.0).abs() < 0.3, "I {}", m.integrated());
}

#[test]
fn eq_peak_gain_matches_design() {
    let mut s = DspSettings::default();
    s.eq_enabled = true;
    s.bands = vec![EqBand { kind: FilterKind::Peak, freq: 1000.0, gain: 6.0, q: 1.0, enabled: true }];
    let mut chain = DspChain::new(s, 48000);
    let mut buf: Vec<f32> = (0..48000)
        .flat_map(|i| {
            let v = (0.25 * (2.0 * PI * 1000.0 * i as f64 / 48000.0).sin()) as f32;
            [v, v]
        })
        .collect();
    chain.process(&mut buf);
    let peak = buf[48000..].iter().fold(0f32, |m, v| m.max(v.abs()));
    let gain_db = 20.0 * (peak / 0.25).log10();
    assert!((gain_db - 6.0).abs() < 0.1, "gain {gain_db} dB");
    assert!(DspChain::new(DspSettings::default(), 48000).is_transparent());
}

#[test]
fn queue_shuffle_keeps_current_and_restores_order() {
    let tracks: Vec<Track> = (0..20)
        .map(|i| {
            let mut t = track_for(&PathBuf::from(format!("{i}.flac")));
            t.id = i.to_string();
            t
        })
        .collect();
    let mut q = Queue::new();
    q.replace(tracks, 5);
    let cur = q.current_item().unwrap().qid;
    let original: Vec<u64> = q.items.iter().map(|i| i.qid).collect();
    q.set_shuffle(true);
    assert_eq!(q.current_item().unwrap().qid, cur);
    assert_eq!(&q.items[..5].iter().map(|i| i.qid).collect::<Vec<_>>(), &original[..5]);
    q.set_shuffle(false);
    assert_eq!(q.items.iter().map(|i| i.qid).collect::<Vec<_>>(), original);
    assert_eq!(q.current_item().unwrap().qid, cur);

    q.repeat = Repeat::Off;
    assert_eq!(q.next_after(19, false), None);
    q.repeat = Repeat::All;
    assert_eq!(q.next_after(19, false), Some(0));
    q.repeat = Repeat::One;
    assert_eq!(q.next_after(7, false), Some(7));
    assert_eq!(q.next_after(7, true), Some(8), "manual next ignores repeat-one");
}

#[test]
fn cue_sheet_in_gbk() {
    let sheet = "PERFORMER \"周杰伦\"\r\nTITLE \"叶惠美\"\r\nREM DATE 2003\r\nFILE \"CDImage.wav\" WAVE\r\n  TRACK 01 AUDIO\r\n    TITLE \"以父之名\"\r\n    INDEX 01 00:00:00\r\n  TRACK 02 AUDIO\r\n    TITLE \"懦夫\"\r\n    INDEX 00 05:39:10\r\n    INDEX 01 05:41:30\r\n";
    let (gbk, _, _) = encoding_rs::GBK.encode(sheet);
    let decoded = text::decode(&gbk);
    let cs = cue::parse(&decoded);
    assert_eq!(cs.performer.as_deref(), Some("周杰伦"));
    assert_eq!(cs.date.as_deref(), Some("2003"));
    let f = &cs.files[0];
    assert_eq!(f.name, "CDImage.wav");
    assert_eq!(f.tracks.len(), 2);
    assert_eq!(f.tracks[1].title.as_deref(), Some("懦夫"));
    assert!((f.tracks[1].start - (5.0 * 60.0 + 41.0 + 30.0 / 75.0)).abs() < 1e-9);
}

#[test]
fn lrc_parsing() {
    let text = "[ti:Test]\n[offset:+500]\n[00:12.34]你好世界\n[00:20.00][00:15.00]重复\n[00:30.00]<00:30.00>Hel<00:30.50>lo <00:31.00>world\n";
    let lines = lyrics::parse_lrc(text).unwrap();
    assert_eq!(lines.len(), 4);
    assert!((lines[0].time - 11.84).abs() < 1e-9);
    assert_eq!(lines[0].text, "你好世界");
    assert_eq!(lines[1].text, "重复");
    assert!((lines[1].time - 14.5).abs() < 1e-9, "sorted, offset applied");
    assert_eq!(lines[3].text, "Hello world");
    assert_eq!(lines[3].words.len(), 3);
    assert!((lines[3].words[1].time - 30.0).abs() < 1e-9);
}


/// Drives the real engine against the default audio device (needs speakers/headphones).
/// Run with: cargo test --lib engine_scrub_and_seek -- --ignored --nocapture
#[test]
#[ignore]
fn engine_scrub_and_seek() {
    use crate::audio::engine::{Cmd, Engine, EngineSettings};
    use std::sync::Arc;
    use std::time::Duration;
    let path = tmp("scrub.wav");
    let frames: Vec<(i16, i16)> = (0..44100 * 30)
        .map(|i| {
            let s = ((2.0 * PI * 220.0 * i as f64 / 44100.0).sin() * 3000.0) as i16;
            (s, s)
        })
        .collect();
    write_wav_i16(&path, 44100, &frames);
    let mut t = track_for(&path);
    t.duration = 30.0;
    let mut settings = EngineSettings::default();
    settings.volume = 0.05;
    let engine = Engine::new(settings, Arc::new(|_| {}), Arc::new(|_| {}));
    let pos = |e: &Engine| e.shared.locate().map(|(_, p)| p).unwrap_or(-1.0);
    engine.send(Cmd::PlayTracks { tracks: vec![t], start: 0 });
    std::thread::sleep(Duration::from_millis(800));
    println!("playing at {:.2}", pos(&engine));
    engine.send(Cmd::Seek(10.0));
    std::thread::sleep(Duration::from_millis(400));
    println!("after seek(10) {:.2}", pos(&engine));
    for i in 0..20 {
        engine.send(Cmd::Scrub { pos: 15.0 + i as f64 * 0.3, active: true });
        std::thread::sleep(Duration::from_millis(16));
        if i % 5 == 0 {
            println!("scrubbing target {:.2} -> {:.2}", 15.0 + i as f64 * 0.3, pos(&engine));
        }
    }
    engine.send(Cmd::Scrub { pos: 22.0, active: false });
    std::thread::sleep(Duration::from_millis(400));
    let p = pos(&engine);
    println!("after scrub release at 22 -> {p:.2}");
    assert!((p - 22.4).abs() < 0.5, "position {p}");
}

#[test]
fn folder_matching_is_by_whole_components() {
    use crate::library::path_in_folder;
    let sep = std::path::MAIN_SEPARATOR;
    let music = format!("{sep}data{sep}Music");
    let inside = format!("{music}{sep}a.flac");
    let sibling = format!("{sep}data{sep}Music2{sep}a.flac");
    assert!(path_in_folder(&inside, &music));
    assert!(path_in_folder(&inside, &format!("{music}{sep}")));
    assert!(path_in_folder(&music, &music));
    assert!(!path_in_folder(&sibling, &music));
    if cfg!(windows) {
        assert!(path_in_folder(r"c:/data/music/a.flac", r"C:\Data\Music"));
        assert!(!path_in_folder(r"C:\Data\Music2\a.flac", r"c:\data\music"));
    }
}

#[test]
fn store_keeps_sibling_folders_and_dedupes() {
    use crate::library::Store;
    let root = tmp("store-folders");
    let _ = std::fs::remove_dir_all(&root);
    let (a, b) = (root.join("Music"), root.join("Music2"));
    std::fs::create_dir_all(&a).unwrap();
    std::fs::create_dir_all(&b).unwrap();
    write_wav_i16(&a.join("one.wav"), 44100, &[(0, 0); 441]);
    write_wav_i16(&b.join("two.wav"), 44100, &[(0, 0); 441]);
    let store = Store::load(root.join("appdata"));
    store.add_folder(&a).unwrap();
    store.add_folder(&b).unwrap();
    // Re-adding the same folder (or one inside it) must not duplicate anything.
    store.add_folder(&a).unwrap();
    let variant = if cfg!(windows) { PathBuf::from(a.to_string_lossy().to_uppercase()) } else { a.clone() };
    let lib = store.add_folder(&variant).unwrap();
    assert_eq!(lib.tracks.len(), 2, "duplicate tracks after re-import");
    assert_eq!(lib.folders.len(), 2);
    let lib = store.remove_folder(&a.to_string_lossy()).unwrap();
    assert_eq!(lib.tracks.len(), 1, "removing Music must keep Music2's tracks");
    assert!(lib.tracks[0].path.contains("Music2"));
    assert!(b.join("two.wav").exists() && a.join("one.wav").exists(), "files on disk untouched");
}

#[test]
fn corrupt_store_file_is_preserved_not_overwritten() {
    use crate::library::Store;
    let dir = tmp("store-corrupt");
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("playlists.json"), b"{ not json").unwrap();
    let store = Store::load(dir.clone());
    assert!(store.playlists.read().is_empty());
    store.save_playlists().unwrap();
    let backups: Vec<_> = std::fs::read_dir(&dir)
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| e.file_name().to_string_lossy().starts_with("playlists.corrupt-"))
        .collect();
    assert_eq!(backups.len(), 1);
    assert_eq!(std::fs::read(backups[0].path()).unwrap(), b"{ not json");
}

#[test]
fn save_failure_is_reported() {
    use crate::library::Store;
    let dir = tmp("store-readonly");
    let _ = std::fs::remove_dir_all(&dir);
    let store = Store::load(dir.clone());
    // Make the target a directory so the final rename cannot succeed.
    std::fs::create_dir_all(dir.join("playlists.json").join("blocker")).unwrap();
    assert!(store.save_playlists().is_err());
}

#[test]
fn removing_playing_item_points_current_at_its_successor() {
    let tracks: Vec<Track> = (0..3)
        .map(|i| {
            let mut t = track_for(&PathBuf::from(format!("{i}.flac")));
            t.id = i.to_string();
            t
        })
        .collect();
    let mut q = Queue::new();
    q.repeat = Repeat::Off;

    // Middle item: the one that slides into its slot plays next.
    q.replace(tracks.clone(), 1);
    let after = q.items[2].qid;
    q.remove(q.items[1].qid);
    assert_eq!(q.current_item().map(|i| i.qid), Some(after));

    // Last item without repeat: nothing follows (it must not replay the previous one).
    q.replace(tracks.clone(), 2);
    q.remove(q.items[2].qid);
    assert_eq!(q.current, None);

    // Last item with repeat-all wraps to the start.
    q.repeat = Repeat::All;
    q.replace(tracks, 2);
    let first = q.items[0].qid;
    q.remove(q.items[2].qid);
    assert_eq!(q.current_item().map(|i| i.qid), Some(first));
}

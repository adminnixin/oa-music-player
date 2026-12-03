//! Small deterministic regressions for personal-use correctness, without a device.
use crate::audio::{dsd, dsp::DspPatch, queue::Queue, source::{self, StereoMix}, stretch::Wsola};
use crate::library::{self, PlaylistEdit, PlaylistEntry, Store};
use crate::tests::{track_for, write_wav_i16};
use std::{io::Cursor, path::PathBuf, sync::{Arc, Barrier}};
use symphonia::core::audio::Channels as C;

fn dir(name: &str) -> PathBuf {
    let unique = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
    let p = std::env::temp_dir().join("oa-music-regressions").join(format!("{name}-{}-{unique}", std::process::id()));
    std::fs::create_dir_all(&p).unwrap();
    p
}

fn create(id: &str) -> PlaylistEdit { PlaylistEdit::Create { id: id.into(), name: id.into(), entries: vec![] } }
fn entry(id: &str) -> PlaylistEntry { PlaylistEntry { id: id.into(), track: track_for(&PathBuf::from("same.wav")) } }

#[test]
fn two_windows_merge_playlist_operations_and_persist() {
    let root = dir("windows");
    let store = Arc::new(Store::load(root.clone()));
    let barrier = Arc::new(Barrier::new(2));
    let workers: Vec<_> = ["A", "B"].into_iter().map(|id| {
        let (store, barrier) = (store.clone(), barrier.clone());
        std::thread::spawn(move || { barrier.wait(); store.edit_playlist(create(id)).unwrap(); })
    }).collect();
    for t in workers { t.join().unwrap(); }
    let snap = store.playlist_snapshot();
    assert_eq!(snap.playlists.len(), 2);
    assert_eq!(snap.revision, 2);
    store.edit_playlist(PlaylistEdit::AddTracks { id: "A".into(), entries: vec![entry("first")] }).unwrap();
    store.edit_playlist(PlaylistEdit::Rename { id: "A".into(), name: "Renamed".into() }).unwrap();
    let snap = store.edit_playlist(PlaylistEdit::AddTracks { id: "A".into(), entries: vec![entry("second")] }).unwrap();
    let a = snap.playlists.iter().find(|p| p.id == "A").unwrap();
    assert_eq!(a.name, "Renamed");
    assert_eq!(a.entry_ids, ["first", "second"]);
    assert_eq!(serde_json::to_value(&snap.playlists).unwrap(), serde_json::from_slice::<serde_json::Value>(&std::fs::read(root.join("playlists.json")).unwrap()).unwrap());
}

#[test]
fn failed_playlist_save_keeps_memory_revision_and_disk() {
    let root = dir("playlist-failure");
    let store = Store::load(root.clone());
    store.edit_playlist(create("A")).unwrap();
    let before = std::fs::read(root.join("playlists.json")).unwrap();
    std::fs::create_dir(root.join("playlists.json.tmp")).unwrap();
    assert!(store.edit_playlist(create("B")).is_err());
    assert!(store.edit_playlist(PlaylistEdit::Rename { id: "A".into(), name: "lost".into() }).is_err());
    assert_eq!(store.playlist_snapshot().revision, 1);
    assert_eq!(store.playlist_snapshot().playlists[0].name, "A");
    assert_eq!(store.playlist_snapshot().playlists.len(), 1);
    assert_eq!(std::fs::read(root.join("playlists.json")).unwrap(), before);
}

#[test]
fn legacy_playlists_gain_stable_independent_entry_ids() {
    let root = dir("legacy");
    let track = track_for(&PathBuf::from("same.wav"));
    let legacy = serde_json::json!([{ "id": "A", "name": "A", "tracks": [track, track, track] }]);
    std::fs::write(root.join("playlists.json"), serde_json::to_vec(&legacy).unwrap()).unwrap();
    let store = Store::load(root.clone());
    let ids = store.playlist_snapshot().playlists[0].entry_ids.clone();
    assert_eq!(ids.iter().collect::<std::collections::HashSet<_>>().len(), 3);
    assert_eq!(Store::load(root.clone()).playlist_snapshot().playlists[0].entry_ids, ids);
    store.edit_playlist(PlaylistEdit::RemoveTrack { id: "A".into(), entry_id: ids[1].clone() }).unwrap();
    let snap = store.edit_playlist(PlaylistEdit::MoveTrack { id: "A".into(), entry_id: ids[2].clone(), before_entry_id: Some(ids[0].clone()) }).unwrap();
    assert_eq!(snap.playlists[0].entry_ids, [ids[2].clone(), ids[0].clone()]);
    assert_eq!(Store::load(root).playlist_snapshot().playlists[0].entry_ids, snap.playlists[0].entry_ids);
}

#[test]
fn playlist_retry_does_not_duplicate_an_entry() {
    let store = Store::load(dir("retry"));
    store.edit_playlist(create("A")).unwrap();
    let edit = PlaylistEdit::AddTracks { id: "A".into(), entries: vec![entry("one")] };
    store.edit_playlist(edit.clone()).unwrap();
    assert_eq!(store.edit_playlist(edit).unwrap().playlists[0].tracks.len(), 1);
}

#[test]
fn offline_and_unreadable_scan_keep_the_entire_library() {
    let root = dir("offline");
    let a = root.join("music");
    let b = root.join("offline");
    std::fs::create_dir(&a).unwrap(); std::fs::create_dir(&b).unwrap();
    write_wav_i16(&a.join("one.wav"), 44100, &[(2, 2); 441]);
    write_wav_i16(&b.join("two.wav"), 44100, &[(3, 3); 441]);
    let store = Store::load(root.join("data"));
    store.add_folder(&a).unwrap(); store.add_folder(&b).unwrap();
    let before = serde_json::to_value(store.library.read().clone()).unwrap();
    let disk = std::fs::read(root.join("data/library.json")).unwrap();
    std::fs::rename(&b, root.join("disconnected")).unwrap();
    write_wav_i16(&a.join("new.wav"), 44100, &[(4, 4); 441]);
    assert!(store.rescan().is_err());
    assert_eq!(serde_json::to_value(store.library.read().clone()).unwrap(), before);
    assert_eq!(std::fs::read(root.join("data/library.json")).unwrap(), disk);
    std::fs::write(a.join("broken.wav"), b"not audio").unwrap();
    assert!(store.add_folder(&a).is_err());
    assert_eq!(serde_json::to_value(store.library.read().clone()).unwrap(), before);
}

#[test]
fn failed_library_save_does_not_commit_import_or_removal() {
    let root = dir("library-failure");
    let music = root.join("music"); std::fs::create_dir(&music).unwrap();
    write_wav_i16(&music.join("one.wav"), 44100, &[(2, 2); 441]);
    let store = Store::load(root.join("data"));
    store.add_folder(&music).unwrap();
    let before = serde_json::to_value(store.library.read().clone()).unwrap();
    let disk = std::fs::read(root.join("data/library.json")).unwrap();
    std::fs::create_dir(root.join("data/library.json.tmp")).unwrap();
    write_wav_i16(&music.join("two.wav"), 44100, &[(3, 3); 441]);
    assert!(store.add_folder(&music).is_err());
    assert!(store.remove_folder(&music.to_string_lossy()).is_err());
    assert_eq!(serde_json::to_value(store.library.read().clone()).unwrap(), before);
    assert_eq!(std::fs::read(root.join("data/library.json")).unwrap(), disk);
}

#[test]
fn genuinely_empty_folder_removes_old_entries() {
    let root = dir("empty-folder");
    let music = root.join("music"); std::fs::create_dir(&music).unwrap();
    let wav = music.join("one.wav"); write_wav_i16(&wav, 44100, &[(2, 2); 441]);
    let store = Store::load(root.join("data")); store.add_folder(&music).unwrap();
    std::fs::remove_file(wav).unwrap();
    assert!(store.rescan().unwrap().tracks.is_empty());
}

#[test]
fn invalid_cue_falls_back_to_the_audio_file() {
    let root = dir("cue");
    write_wav_i16(&root.join("album.wav"), 44100, &[(2, 2); 44100]);
    for sheet in ["FILE \"album.wav\" WAVE", "FILE \"album.wav\" WAVE\nTRACK 01 AUDIO", "FILE \"album.wav\" WAVE\nTRACK 01 AUDIO\nINDEX 01 00:02:00", "FILE \"album.wav\" WAVE\nTRACK 01 AUDIO\nINDEX 01 00:00:00\nTRACK 02 AUDIO\nINDEX 01 00:00:00"] {
        std::fs::write(root.join("album.cue"), sheet).unwrap();
        let tracks = library::scan(&[root.clone()]).unwrap();
        assert_eq!(tracks.len(), 1); assert!(tracks[0].cue.is_none());
    }
}

#[test]
fn empty_inverted_and_nonfinite_track_bounds_are_rejected() {
    let root = dir("bounds"); let wav = root.join("one.wav");
    write_wav_i16(&wav, 44100, &[(2, 2); 441]);
    for (start, end) in [(0.0, Some(0.0)), (0.005, Some(0.002)), (f64::NAN, None), (-1.0, None), (0.0, Some(f64::INFINITY)), (1.0, None)] {
        assert!(source::open(&wav, start, end).is_err(), "{start:?} {end:?}");
    }
}

fn dsf_fixture() -> Vec<u8> {
    let mut b = vec![0; 92 + 8192];
    b[..4].copy_from_slice(b"DSD "); b[4..12].copy_from_slice(&28u64.to_le_bytes());
    let len = b.len() as u64; b[12..20].copy_from_slice(&len.to_le_bytes());
    b[28..32].copy_from_slice(b"fmt "); b[32..40].copy_from_slice(&52u64.to_le_bytes());
    for (at, v) in [(40, 1u32), (48, 2), (52, 2), (56, 2_822_400), (60, 1), (72, 4096)] { b[at..at+4].copy_from_slice(&v.to_le_bytes()); }
    b[64..72].copy_from_slice(&32768u64.to_le_bytes());
    b[80..84].copy_from_slice(b"data"); b[84..92].copy_from_slice(&8204u64.to_le_bytes()); b
}

#[test]
fn malformed_dsf_is_rejected_before_any_decoder_allocation() {
    let good = dsf_fixture();
    assert!(dsd::read_header(&mut Cursor::new(&good)).is_ok());
    for (at, v) in [(52, u32::MAX), (52, 0), (48, 0), (56, 0), (56, u32::MAX), (60, 32), (72, 0), (72, u32::MAX)] {
        let mut b = good.clone(); b[at..at+4].copy_from_slice(&v.to_le_bytes());
        assert!(dsd::read_header(&mut Cursor::new(b)).is_err(), "field {at}");
    }
    for (at, v) in [(32, 51u64), (32, u64::MAX), (64, u64::MAX), (84, 11), (84, u64::MAX), (20, 1)] {
        let mut b = good.clone(); b[at..at+8].copy_from_slice(&v.to_le_bytes());
        assert!(dsd::read_header(&mut Cursor::new(b)).is_err(), "field {at}");
    }
    assert!(dsd::read_header(&mut Cursor::new(&good[..92])).is_err());
}

#[test]
fn every_channel_reaches_its_correct_stereo_side() {
    let stereo = C::FRONT_LEFT | C::FRONT_RIGHT;
    let rear = C::REAR_LEFT | C::REAR_RIGHT;
    for layout in [stereo | rear, stereo | C::FRONT_CENTRE | rear, stereo | C::FRONT_CENTRE | C::LFE1 | rear | C::SIDE_LEFT | C::SIDE_RIGHT] {
        let mix = StereoMix::new(layout);
        for (i, channel) in layout.iter().enumerate() {
            let mut frame = vec![0.0; layout.count()]; frame[i] = 1.0;
            let (l, r) = mix.fold(&frame);
            if (C::FRONT_RIGHT | C::REAR_RIGHT | C::SIDE_RIGHT).intersects(channel) { assert_eq!(l, 0.0); assert!(r > 0.0); }
            else if (C::FRONT_LEFT | C::REAR_LEFT | C::SIDE_LEFT).intersects(channel) { assert!(l > 0.0); assert_eq!(r, 0.0); }
            else { assert!(l > 0.0 && r > 0.0); }
        }
    }
    assert_eq!(StereoMix::new(stereo).fold(&[0.25, -0.5]), (0.25, -0.5));
}

#[test]
fn quad_wav_rear_right_survives_the_real_decoder() {
    let root = dir("quad"); let wav = root.join("quad.wav");
    let mut data = Vec::new();
    data.extend_from_slice(b"RIFF"); data.extend_from_slice(&(60u32 + 400 * 8).to_le_bytes());
    data.extend_from_slice(b"WAVEfmt "); data.extend_from_slice(&40u32.to_le_bytes());
    data.extend_from_slice(&0xfffeu16.to_le_bytes()); data.extend_from_slice(&4u16.to_le_bytes());
    data.extend_from_slice(&48000u32.to_le_bytes()); data.extend_from_slice(&(48000u32 * 8).to_le_bytes());
    data.extend_from_slice(&8u16.to_le_bytes()); data.extend_from_slice(&16u16.to_le_bytes());
    data.extend_from_slice(&22u16.to_le_bytes()); data.extend_from_slice(&16u16.to_le_bytes());
    data.extend_from_slice(&0x33u32.to_le_bytes()); // FL, FR, rear L, rear R (no centre/LFE)
    data.extend_from_slice(&[1, 0, 0, 0, 0, 0, 0x10, 0, 0x80, 0, 0, 0xaa, 0, 0x38, 0x9b, 0x71]);
    data.extend_from_slice(b"data"); data.extend_from_slice(&(400u32 * 8).to_le_bytes());
    for _ in 0..400 { for v in [0i16, 0, 0, 10000] { data.extend_from_slice(&v.to_le_bytes()); } }
    std::fs::write(&wav, data).unwrap();
    let mut source = source::open(&wav, 0.0, None).unwrap(); let mut out = vec![];
    assert_eq!(source.read(&mut out, 400), 400);
    assert!(out.chunks_exact(2).all(|f| f[0] == 0.0 && f[1] > 0.1));
}

#[test]
fn wsola_drains_short_audio_and_has_exact_duration() {
    for frames in [0usize, 1, 64, 511, 2000, 4095, 9000] {
        for speed in [0.5, 1.25, 2.0, 4.0] {
            let input = vec![0.25; frames * 2]; let mut out = vec![]; let mut ws = Wsola::new();
            for chunk in input.chunks(254) { ws.process(chunk, speed, &mut out); }
            ws.flush(&mut out);
            assert_eq!(out.len() / 2, (frames as f64 / speed).round() as usize, "{frames} at {speed}");
            if !out.is_empty() { assert!(out.iter().any(|s| s.abs() > 0.1), "silent {frames} at {speed}"); }
            let length = out.len(); ws.flush(&mut out); assert_eq!(out.len(), length);
        }
    }
}

#[test]
fn wsola_flush_processes_sound_in_unfinished_input() {
    let mut input = vec![0.0; 6500 * 2]; input[5300 * 2..].fill(0.5);
    let mut ws = Wsola::new(); let mut out = vec![];
    for chunk in input.chunks(4096) { ws.process(chunk, 2.0, &mut out); }
    ws.flush(&mut out);
    assert_eq!(out.len() / 2, 3250);
    assert!(out.iter().any(|x| x.abs() > 0.01), "the only sound was in buffered end-of-stream input");
}

#[test]
fn shuffle_restores_manual_moves_and_play_next_insertions() {
    let tracks = (0..4).map(|i| track_for(&PathBuf::from(format!("{i}.wav")))).collect();
    let mut q = Queue::new(); q.replace(tracks, 0); q.move_item(3, 1);
    let order: Vec<_> = q.items.iter().map(|i| i.qid).collect();
    q.set_shuffle(true); q.set_shuffle(false);
    assert_eq!(q.items.iter().map(|i| i.qid).collect::<Vec<_>>(), order);
    q.set_shuffle(true);
    q.add(vec![track_for(&PathBuf::from("next.wav"))], true);
    let next = q.items[1].qid; q.set_shuffle(false);
    assert_eq!(q.items[1].qid, next);
}

#[test]
fn independent_dsp_patches_do_not_undo_other_panels() {
    let mut s = crate::audio::dsp::DspSettings::default();
    DspPatch { crossfeed_enabled: Some(true), ..Default::default() }.apply(&mut s);
    DspPatch { preamp_db: Some(-3.0), ..Default::default() }.apply(&mut s);
    assert!(s.crossfeed_enabled); assert_eq!(s.preamp_db, -3.0);
}

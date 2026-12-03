//! The playback state machine.
//!
//! ```text
//!            PlayTracks / PlayQid / Play
//!   Stopped ────────────────────────────▶ Playing ◀──── Play / Toggle ────┐
//!      ▲                                    │  │                          │
//!      │ Stop / end of queue (drained)      │  └──── Pause / Toggle ──▶ Paused
//!      └────────────────────────────────────┘
//! ```
//!
//! A **deck** is one opened track: source -> (WSOLA if speed != 1) -> (resampler if rates
//! differ). The engine holds the current deck and preloads the next one ~30 s before the
//! end. Gapless: when the current deck runs dry mid-chunk, the next deck fills the rest of
//! the very same chunk. Crossfade: both decks are read and mixed with equal-power curves.
//!
//! Every time the audible track or its time base changes, a [`Segment`] is recorded at the
//! device-frame index where the change will be *heard*. The UI position is derived from the
//! backend playback clock, accounting for the ring and device buffers. Shared-mode
//! timing uses the driver's predicted playback timestamps.

use anyhow::Result;
use crossbeam_channel::{unbounded, Receiver, RecvTimeoutError, Sender, TryRecvError};
use parking_lot::Mutex;
use rtrb::{Producer, RingBuffer};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::Path;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant};

use super::dsp::{DspAck, DspChain, DspPatch, DspSettings};
use super::output::{self, OutputConfig, OutputHandle, OutputInfo, Segment, Shared};
use super::queue::{Queue, QueueItem, Repeat};
use super::resample::StreamResampler;
use super::source::{self, Source};
use super::stretch::Wsola;
use crate::library::Track;
use crate::error::AppError;

const CHUNK: usize = 1024; // frames per render step
const TARGET_MS: usize = 200; // buffered audio kept ahead of the device
const RING_CAP: usize = 1 << 19; // samples (~1.3 s at 192 kHz stereo)
const TAP_CAP: usize = 1 << 17;
const PRELOAD_SECS: f64 = 30.0;
const FADE_IN: usize = 256;
const SCRUB_INTERVAL: Duration = Duration::from_millis(60);

pub enum Cmd {
    PlayTracks { tracks: Vec<Track>, start: usize },
    Enqueue { tracks: Vec<Track>, next: bool },
    PlayQid(u64),
    Play,
    Pause,
    Toggle,
    Stop,
    Next,
    Prev,
    Seek(f64),
    Scrub { pos: f64, active: bool },
    SetVolume(f32),
    SetSpeed(f64),
    SetShuffle(bool),
    SetRepeat(Repeat),
    SetCrossfade { secs: f64, skip_same_album: bool },
    QueueRemove(u64),
    QueueMove { from: usize, to: usize },
    QueueClear,
    PatchDsp(DspPatch, Sender<DspAck>),
    SetOutput(OutputConfig),
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct EngineSettings {
    pub volume: f32,
    pub dsp: DspSettings,
    pub output: OutputConfig,
    pub crossfade: f64,
    pub crossfade_skip_same_album: bool,
    pub shuffle: bool,
    pub repeat: Repeat,
}

impl Default for EngineSettings {
    fn default() -> Self {
        Self {
            volume: 0.8,
            dsp: DspSettings::default(),
            output: OutputConfig::default(),
            crossfade: 0.0,
            crossfade_skip_same_album: true,
            shuffle: false,
            repeat: Repeat::Off,
        }
    }
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum PlayState {
    Stopped,
    Playing,
    Paused,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PlayerSnapshot {
    pub state: PlayState,
    /// Only present when the queue changed since the previous event (it can be thousands
    /// of tracks, so it is not re-sent for play/pause/volume/seek updates).
    pub queue: Option<Vec<QueueItem>>,
    pub queue_revision: u64,
    /// Queue item currently being decoded (the audible one comes with analysis frames).
    pub current_qid: Option<u64>,
    pub shuffle: bool,
    pub repeat: Repeat,
    pub volume: f32,
    pub speed: f64,
    pub crossfade: f64,
    pub crossfade_skip_same_album: bool,
    pub output: Option<OutputInfo>,
    pub output_config: OutputConfig,
    pub source_rate: Option<u32>,
    pub resampling: bool,
    pub bit_perfect: bool,
    pub dsp: DspSettings,
    pub error: Option<AppError>,
    pub dsp_revision: u64,
    pub revision: u64,
}

pub type Emitter = Arc<dyn Fn(&PlayerSnapshot) + Send + Sync>;
pub type Persister = Arc<dyn Fn(&EngineSettings) + Send + Sync>;

pub struct Engine {
    tx: Sender<Cmd>,
    pub shared: Arc<Shared>,
    snapshot: Arc<Mutex<Option<PlayerSnapshot>>>,
}

impl Engine {
    pub fn new(settings: EngineSettings, emit: Emitter, persist: Persister) -> Self {
        let (tx, rx) = unbounded();
        let shared = Arc::new(Shared::new(settings.volume));
        let snapshot = Arc::new(Mutex::new(None));
        let core_shared = shared.clone();
        let core_snap = snapshot.clone();
        std::thread::Builder::new()
            .name("audio-engine".into())
            .spawn(move || Core::new(rx, core_shared, core_snap, emit, persist, settings).run())
            .expect("spawn engine thread");
        Self { tx, shared, snapshot }
    }

    pub fn send(&self, cmd: Cmd) {
        let _ = self.tx.send(cmd);
    }

    pub fn snapshot(&self) -> Option<PlayerSnapshot> {
        self.snapshot.lock().clone()
    }
}

// ───────────────────────────── Deck ─────────────────────────────

struct Deck {
    qid: u64,
    track: Track,
    source: Box<dyn Source>,
    src_rate: u32,
    out_rate: u32,
    speed: f64,
    stretch: Option<Wsola>,
    resampler: Option<StreamResampler>,
    buf: Vec<f32>,
    buf_pos: usize,
    src_tmp: Vec<f32>,
    stage: Vec<f32>,
    src_eof: bool,
    done: bool,
    /// Track position (s) of the next frame `read` returns.
    out_pos: f64,
    duration: f64,
    fade_in: usize,
}

impl Deck {
    fn open(item: &QueueItem, out_rate: u32, speed: f64) -> Result<Self> {
        let t = &item.track;
        let source = source::open(Path::new(&t.path), t.start, t.end)?;
        let src_rate = source.sample_rate();
        let duration = match source.duration() {
            Some(d) if d > 0.0 => d,
            _ if t.duration > 0.0 => t.duration,
            // Header had no length and the library entry predates scan_duration.
            _ => source::scan_duration(Path::new(&t.path)).map(|d| (d - t.start).max(0.0)).unwrap_or(0.0),
        };
        let mut d = Self {
            qid: item.qid,
            track: t.clone(),
            source,
            src_rate,
            out_rate,
            speed: 1.0,
            stretch: None,
            resampler: None,
            buf: Vec::with_capacity(16384),
            buf_pos: 0,
            src_tmp: Vec::with_capacity(8192),
            stage: Vec::with_capacity(8192),
            src_eof: false,
            done: false,
            out_pos: 0.0,
            duration,
            fade_in: 0,
        };
        d.configure(out_rate);
        d.set_speed(speed);
        Ok(d)
    }

    fn configure(&mut self, out_rate: u32) {
        self.out_rate = out_rate;
        self.resampler = if self.src_rate != out_rate {
            StreamResampler::new(self.src_rate, out_rate).ok()
        } else {
            None
        };
    }

    fn set_speed(&mut self, s: f64) {
        if (s - 1.0).abs() < 1e-3 {
            self.speed = 1.0;
            self.stretch = None;
        } else {
            self.speed = s;
            if self.stretch.is_none() {
                self.stretch = Some(Wsola::new());
            }
        }
    }

    fn remaining(&self) -> f64 {
        ((self.duration - self.out_pos) / self.speed).max(0.0)
    }

    fn seek(&mut self, pos: f64) -> Result<()> {
        self.source.seek(pos)?;
        self.src_eof = false;
        self.done = false;
        self.buf.clear();
        self.buf_pos = 0;
        if self.stretch.is_some() {
            self.stretch = Some(Wsola::new());
        }
        self.configure(self.out_rate);
        self.out_pos = pos;
        self.fade_in = FADE_IN;
        Ok(())
    }

    /// Decode -> stretch -> resample one block into `buf`. False once fully drained.
    fn refill(&mut self) -> bool {
        self.buf.clear();
        self.buf_pos = 0;
        if self.done {
            return false;
        }
        self.src_tmp.clear();
        let n = if self.src_eof { 0 } else { self.source.read(&mut self.src_tmp, 4096) };
        if n == 0 {
            self.src_eof = true;
        }
        let staged: &[f32] = match self.stretch.as_mut() {
            Some(ws) => {
                self.stage.clear();
                if n > 0 {
                    ws.process(&self.src_tmp, self.speed, &mut self.stage);
                } else {
                    ws.flush(&mut self.stage);
                }
                &self.stage
            }
            None => &self.src_tmp,
        };
        match self.resampler.as_mut() {
            Some(rs) => {
                rs.push(staged, &mut self.buf);
                if self.src_eof {
                    rs.flush(&mut self.buf);
                }
            }
            None => self.buf.extend_from_slice(staged),
        }
        if self.src_eof {
            self.done = true;
        }
        true
    }

    /// Append up to `frames` device-rate stereo frames. Fewer than requested = track ended.
    fn read(&mut self, out: &mut Vec<f32>, frames: usize) -> usize {
        let mut got = 0;
        while got < frames {
            if self.buf_pos >= self.buf.len() {
                if !self.refill() {
                    break;
                }
                continue;
            }
            let n = ((self.buf.len() - self.buf_pos) / 2).min(frames - got);
            let s = &self.buf[self.buf_pos..self.buf_pos + n * 2];
            if self.fade_in > 0 {
                for fr in s.chunks_exact(2) {
                    let g = if self.fade_in > 0 {
                        self.fade_in -= 1;
                        1.0 - self.fade_in as f32 / FADE_IN as f32
                    } else {
                        1.0
                    };
                    out.push(fr[0] * g);
                    out.push(fr[1] * g);
                }
            } else {
                out.extend_from_slice(s);
            }
            self.buf_pos += n * 2;
            got += n;
        }
        self.out_pos += got as f64 / self.out_rate as f64 * self.speed;
        got
    }
}

// ───────────────────────────── Core ─────────────────────────────

struct Xfade {
    total: usize,
    done: usize,
}

struct Core {
    rx: Receiver<Cmd>,
    shared: Arc<Shared>,
    snap: Arc<Mutex<Option<PlayerSnapshot>>>,
    emit: Emitter,
    persist: Persister,
    queue: Queue,
    settings: EngineSettings,
    output: Option<OutputHandle>,
    producer: Option<Producer<f32>>,
    out_rate: u32,
    unsupported_rates: HashSet<u32>,
    cur: Option<Deck>,
    next: Option<Deck>,
    xfade: Option<Xfade>,
    rate_switch: bool,
    /// Last deck has decoded completely; its ring/device tail is still controllable.
    draining: bool,
    dsp: DspChain,
    written: u64,
    state: PlayState,
    speed: f64,
    chunk: Vec<f32>,
    xbuf: Vec<f32>,
    scrub_target: Option<f64>,
    scrub_last: Instant,
    scrub_active: bool,
    paused_before_scrub: bool,
    /// When the output last died; a second loss soon after is not retried automatically.
    last_device_loss: Option<Instant>,
    failed: HashSet<u64>,
    error: Option<AppError>,
    dirty: bool,
    queue_dirty: bool,
    revision: u64,
    queue_revision: u64,
    dsp_revision: u64,
}

impl Core {
    fn new(
        rx: Receiver<Cmd>,
        shared: Arc<Shared>,
        snap: Arc<Mutex<Option<PlayerSnapshot>>>,
        emit: Emitter,
        persist: Persister,
        settings: EngineSettings,
    ) -> Self {
        let mut queue = Queue::new();
        queue.shuffle = settings.shuffle;
        queue.repeat = settings.repeat;
        Self {
            rx,
            shared,
            snap,
            emit,
            persist,
            queue,
            dsp: DspChain::new(settings.dsp.clone(), 48_000),
            settings,
            output: None,
            producer: None,
            out_rate: 48_000,
            unsupported_rates: HashSet::new(),
            cur: None,
            next: None,
            xfade: None,
            rate_switch: false,
            draining: false,
            written: 0,
            state: PlayState::Stopped,
            speed: 1.0,
            chunk: Vec::with_capacity(CHUNK * 2),
            xbuf: Vec::with_capacity(CHUNK * 2),
            scrub_target: None,
            scrub_last: Instant::now(),
            scrub_active: false,
            paused_before_scrub: false,
            last_device_loss: None,
            failed: HashSet::new(),
            error: None,
            dirty: true,
            queue_dirty: true,
            queue_revision: 0,
            dsp_revision: 0,
            revision: 0,
        }
    }

    fn run(mut self) {
        self.reopen_output(None);
        loop {
            loop {
                match self.rx.try_recv() {
                    Ok(cmd) => self.handle(cmd),
                    Err(TryRecvError::Empty) => break,
                    Err(TryRecvError::Disconnected) => return,
                }
            }
            if self.shared.device_lost.swap(false, Ordering::SeqCst) {
                self.on_device_lost();
            }
            self.service_scrub();
            let worked = self.pump();
            self.check_end();
            if self.dirty {
                self.publish();
            }
            if !worked {
                match self.rx.recv_timeout(Duration::from_millis(4)) {
                    Ok(cmd) => self.handle(cmd),
                    Err(RecvTimeoutError::Timeout) => {}
                    Err(RecvTimeoutError::Disconnected) => return,
                }
            }
        }
    }

    // ── output management ──

    fn try_open(&self, cfg: &OutputConfig, rate: Option<u32>) -> Result<(OutputHandle, Producer<f32>)> {
        let (prod, cons) = RingBuffer::<f32>::new(RING_CAP);
        let (tap_p, tap_c) = RingBuffer::<f32>::new(TAP_CAP);
        let handle = output::start(cfg, rate, cons, tap_p, self.shared.clone())?;
        *self.shared.tap_rx.lock() = Some(tap_c);
        Ok((handle, prod))
    }

    fn reopen_output(&mut self, rate: Option<u32>) {
        self.output = None; // stops and joins the previous device thread
        self.producer = None;
        self.shared.played.store(self.written, Ordering::SeqCst);
        self.shared.submitted.store(self.written, Ordering::SeqCst);
        self.shared.device_lost.store(false, Ordering::SeqCst);
        self.shared.flush_req.store(false, Ordering::SeqCst);
        let cfg = self.settings.output.clone();
        let opened = match self.try_open(&cfg, rate) {
            Ok(v) => Ok(v),
            Err(e) if cfg.exclusive => {
                self.error = Some(AppError::new("exclusive_unavailable", e.to_string()));
                let shared_cfg = OutputConfig { exclusive: false, ..cfg.clone() };
                self.try_open(&shared_cfg, rate)
            }
            Err(e) => Err(e),
        };
        match opened {
            Ok((handle, prod)) => {
                self.out_rate = handle.info.sample_rate;
                if let Some(r) = rate {
                    if r != self.out_rate {
                        self.unsupported_rates.insert(r);
                    }
                }
                self.output = Some(handle);
                self.producer = Some(prod);
            }
            Err(e) => {
                self.error = Some(AppError::new("output_unavailable", e.to_string()));
            }
        }
        self.shared.device_rate.store(self.out_rate, Ordering::Relaxed);
        self.dsp.configure(self.settings.dsp.clone(), self.out_rate);
        self.dirty = true;
    }

    /// Reopen the output with the current settings and resume from the audible position.
    fn rebuild_output(&mut self) {
        let audible = self.audible();
        let rate = self.cur.as_ref().map(|c| c.src_rate).filter(|_| self.settings.output.rate_lock);
        self.flush();
        self.reopen_output(rate);
        if let Some((qid, pos)) = audible {
            if self.cur.is_some() {
                self.reposition(qid, pos);
            }
        }
    }

    /// The device stream died (unplugged, Bluetooth dropped, device invalidated). Pause,
    /// say so, and try once to reopen, falling back to the system default device. A loss
    /// right after a recovery is left to the user (Play retries) to avoid a reopen loop.
    fn on_device_lost(&mut self) {
        let retry = self.last_device_loss.map_or(true, |t| t.elapsed() > Duration::from_secs(3));
        self.last_device_loss = Some(Instant::now());
        if self.cur.is_some() {
            self.set_paused(true);
        }
        if retry {
            self.rebuild_output();
            if self.cur.is_some() {
                self.set_paused(true); // reposition may have restarted a deck
            }
        } else {
            self.output = None;
            self.producer = None;
        }
        self.error = Some(AppError::new(if self.output.is_some() { "device_changed" } else { "device_disconnected" }, ""));
        self.dirty = true;
    }

    /// Queue index that plays after item `qid`. If `qid` was removed from the queue while
    /// playing, its successor is the item that took its place (`queue.current`).
    fn successor(&self, qid: u64, manual: bool) -> Option<usize> {
        match self.queue.index_of(qid) {
            Some(i) => self.queue.next_after(i, manual),
            None => self.queue.current,
        }
    }

    fn wants_rate(&self, r: u32) -> bool {
        self.settings.output.rate_lock && r != self.out_rate && !self.unsupported_rates.contains(&r)
    }

    /// Drop everything buffered between the engine and the speaker.
    fn flush(&mut self) {
        if self.output.is_some() {
            self.shared.flush_req.store(true, Ordering::Release);
            let t = Instant::now();
            while self.shared.flush_req.load(Ordering::Acquire) && t.elapsed() < Duration::from_millis(150) {
                std::thread::sleep(Duration::from_millis(1));
            }
            self.shared.flush_req.store(false, Ordering::Release);
        }
        self.shared.played.store(self.written, Ordering::SeqCst);
        self.shared.submitted.store(self.written, Ordering::SeqCst);
        self.dsp.reset();
    }

    fn push_segment(&self, start: u64, d: &Deck) {
        let mut segs = self.shared.segments.lock();
        segs.push_back(Segment {
            start,
            qid: d.qid,
            pos: d.out_pos,
            duration: d.duration,
            speed: d.speed,
            rate: self.out_rate,
        });
        while segs.len() > 16 {
            segs.pop_front();
        }
    }

    // ── transport ──

    fn set_paused(&mut self, paused: bool) {
        self.shared.paused.store(paused, Ordering::SeqCst);
        self.state = if paused { PlayState::Paused } else { PlayState::Playing };
        self.dirty = true;
    }

    fn stop(&mut self) {
        self.flush();
        self.shared.segments.lock().clear();
        self.cur = None;
        self.next = None;
        self.xfade = None;
        self.rate_switch = false;
        self.draining = false;
        self.shared.paused.store(true, Ordering::SeqCst);
        self.shared.active.store(false, Ordering::Relaxed);
        self.state = PlayState::Stopped;
        self.dirty = true;
    }

    /// Start playing queue index `idx` from `pos`, skipping unplayable items.
    fn start_index(&mut self, idx: usize, pos: f64) {
        self.flush();
        self.next = None;
        self.xfade = None;
        self.rate_switch = false;
        self.draining = false;
        let mut idx = idx;
        for _ in 0..self.queue.items.len().max(1) {
            let Some(item) = self.queue.items.get(idx).cloned() else { break };
            self.queue.current = Some(idx);
            match Deck::open(&item, self.out_rate, self.speed) {
                Ok(mut d) => {
                    if self.wants_rate(d.src_rate) {
                        self.reopen_output(Some(d.src_rate));
                        d.configure(self.out_rate);
                    }
                    if pos > 0.0 {
                        if let Err(e) = d.seek(pos) {
                            self.error = Some(AppError::new("seek_failed", e.to_string()));
                        }
                    }
                    self.push_segment(self.written, &d);
                    self.cur = Some(d);
                    self.shared.active.store(true, Ordering::Relaxed);
                    self.set_paused(false);
                    return;
                }
                Err(e) => {
                    self.failed.insert(item.qid);
                    self.error = Some(AppError::new("track_unplayable", format!("{}: {e}", item.track.title)));
                    match self.queue.next_after(idx, true) {
                        Some(n) if n != idx => idx = n,
                        _ => break,
                    }
                }
            }
        }
        self.stop();
    }

    /// Re-position playback on the audible item (seek, output change).
    fn reposition(&mut self, qid: u64, pos: f64) {
        self.flush();
        self.draining = false;
        self.rate_switch = false;
        self.xfade = None;
        let keep = self.cur.as_ref().is_some_and(|c| c.qid == qid);
        if !keep {
            if self.next.as_ref().is_some_and(|n| n.qid == qid) {
                self.cur = self.next.take();
            } else if let Some(i) = self.queue.index_of(qid) {
                self.start_index(i, pos);
                return;
            }
        }
        self.next = None;
        let Some(cur) = self.cur.as_mut() else { return };
        cur.configure(self.out_rate);
        if let Err(e) = cur.seek(pos) {
            self.error = Some(AppError::new("seek_failed", e.to_string()));
        }
        if let Some(i) = self.queue.index_of(qid) {
            self.queue.current = Some(i);
        }
        let cur = self.cur.as_ref().unwrap();
        self.push_segment(self.written, cur);
        self.dirty = true;
    }

    fn audible(&self) -> Option<(u64, f64)> {
        self.shared.locate().map(|(s, p)| (s.qid, p)).or_else(|| self.cur.as_ref().map(|c| (c.qid, c.out_pos)))
    }

    fn seek_to(&mut self, pos: f64) {
        if let Some((qid, _)) = self.audible() {
            self.reposition(qid, pos.max(0.0));
        }
    }

    fn service_scrub(&mut self) {
        if let Some(p) = self.scrub_target {
            if self.scrub_last.elapsed() >= SCRUB_INTERVAL {
                self.scrub_target = None;
                self.scrub_last = Instant::now();
                // Each scrub step plays a short grain at normal speed from the new position,
                // so scrubbing is audible at the original pitch (no tape-style chipmunking).
                self.seek_to(p);
            }
        }
    }

    // ── rendering ──

    fn xfade_allowed(&self, cur: &Deck, nx: &Deck) -> bool {
        let same_album = !cur.track.album.is_empty()
            && cur.track.album == nx.track.album
            && cur.track.album_artist == nx.track.album_artist;
        !(self.settings.crossfade_skip_same_album && same_album) && !self.wants_rate(nx.src_rate)
    }

    fn prepare_next(&mut self) {
        let Some(cur) = self.cur.as_ref() else { return };
        let want_idx = self.successor(cur.qid, false);
        let want = want_idx.and_then(|i| self.queue.items.get(i)).map(|i| i.qid);
        if let Some(nx) = &self.next {
            if Some(nx.qid) == want {
                return;
            }
            // Queue changed underneath us: discard the stale preload.
            self.next = None;
            self.xfade = None;
        }
        let (Some(idx), Some(qid)) = (want_idx, want) else { return };
        if cur.remaining() > PRELOAD_SECS && !cur.done {
            return;
        }
        if self.failed.contains(&qid) {
            return;
        }
        let item = self.queue.items[idx].clone();
        match Deck::open(&item, self.out_rate, self.speed) {
            Ok(d) => self.next = Some(d),
            Err(e) => {
                self.failed.insert(qid);
                self.error = Some(AppError::new("track_unplayable", format!("{}: {e}", item.track.title)));
                self.dirty = true;
            }
        }
    }

    /// Current deck ran dry at device frame `boundary`. Returns false at end of queue.
    fn advance(&mut self, boundary: u64) -> bool {
        let finished = self.cur.take();
        let was_xfade = self.xfade.take().is_some();
        self.dirty = true;
        if self.next.as_ref().is_some_and(|n| self.failed.contains(&n.qid)) { self.next = None; }
        if let Some(nx) = self.next.take() {
            self.queue.current = self.queue.index_of(nx.qid);
            if !was_xfade && self.wants_rate(nx.src_rate) {
                // Sample-rate change with rate lock: let the ring drain, then reopen.
                self.cur = Some(nx);
                self.rate_switch = true;
                self.shared.active.store(false, Ordering::Relaxed);
                return true;
            }
            if !was_xfade {
                self.push_segment(boundary, &nx);
            }
            self.cur = Some(nx);
            return true;
        }
        // Nothing preloaded (failed open or queue edited late): try now.
        let mut cand = match finished.as_ref() {
            Some(f) => self.successor(f.qid, false),
            None => self.queue.current,
        };
        for _ in 0..self.queue.items.len() {
            let Some(i) = cand else { break };
            let item = self.queue.items[i].clone();
            if !self.failed.contains(&item.qid) {
                if let Ok(d) = Deck::open(&item, self.out_rate, self.speed) {
                    self.queue.current = Some(i);
                    if self.wants_rate(d.src_rate) {
                        self.cur = Some(d);
                        self.rate_switch = true;
                        self.shared.active.store(false, Ordering::Relaxed);
                        return true;
                    }
                    self.push_segment(boundary, &d);
                    self.cur = Some(d);
                    return true;
                }
                self.failed.insert(item.qid);
            }
            cand = self.queue.next_after(i, false).filter(|&n| n != i);
        }
        self.cur = finished;
        self.draining = true;
        self.shared.active.store(false, Ordering::Relaxed);
        false
    }

    fn pump(&mut self) -> bool {
        if self.cur.is_none() || self.draining {
            return false;
        }
        if self.rate_switch {
            if self.shared.played.load(Ordering::Acquire) < self.written {
                return false; // still draining the old rate
            }
            let rate = self.cur.as_ref().unwrap().src_rate;
            self.reopen_output(Some(rate));
            let out_rate = self.out_rate;
            let cur = self.cur.as_mut().unwrap();
            cur.configure(out_rate);
            let cur = self.cur.as_ref().unwrap();
            self.push_segment(self.written, cur);
            self.rate_switch = false;
            self.shared.active.store(true, Ordering::Relaxed);
        }
        let Some(prod) = self.producer.as_ref() else { return false };
        let cap = prod.buffer().capacity();
        let filled = cap - prod.slots();
        let target = (self.out_rate as usize * 2 * TARGET_MS / 1000).min(cap - CHUNK * 4);
        if filled >= target || prod.slots() < CHUNK * 2 {
            return false;
        }
        self.render() > 0
    }

    fn render(&mut self) -> usize {
        self.prepare_next();
        let mut buf = std::mem::take(&mut self.chunk);
        buf.clear();
        let mut need = CHUNK;
        let mut empty_transitions = 0;
        while need > 0 && !self.rate_switch {
            let Some(cur) = self.cur.as_ref() else { break };

            // Start a crossfade when the current track enters its final `crossfade` seconds.
            if self.xfade.is_none() && self.settings.crossfade > 0.05 && !cur.done {
                if let Some(nx) = self.next.as_ref() {
                    let rem = cur.remaining();
                    if rem <= self.settings.crossfade && self.xfade_allowed(cur, nx) {
                        let total = (rem * self.out_rate as f64) as usize;
                        if total > 256 {
                            self.push_segment(self.written + (buf.len() / 2) as u64, nx);
                            self.xfade = Some(Xfade { total, done: 0 });
                            self.dirty = true; // bit-perfect no longer holds while mixing
                        }
                    }
                }
            }

            let start = buf.len();
            let got = self.cur.as_mut().unwrap().read(&mut buf, need);
            if got == 0 {
                let cur = self.cur.as_ref().unwrap();
                // A source that opens but cannot produce frames must not be reopened
                // forever by Repeat One/All inside this single render call.
                if cur.out_pos == 0.0 {
                    self.failed.insert(cur.qid);
                    self.error = Some(AppError::new("empty_track", cur.track.title.clone()));
                }
                empty_transitions += 1;
                if empty_transitions > self.queue.items.len().max(1) {
                    self.next = None;
                    self.draining = true;
                    self.shared.active.store(false, Ordering::Relaxed);
                    self.dirty = true;
                    break;
                }
            } else { empty_transitions = 0; }
            if let (Some(xf), Some(nx)) = (self.xfade.as_mut(), self.next.as_mut()) {
                self.xbuf.clear();
                let got2 = nx.read(&mut self.xbuf, got);
                for i in 0..got {
                    let p = ((xf.done + i) as f32 / xf.total as f32).min(1.0);
                    let angle = p * std::f32::consts::FRAC_PI_2;
                    let (g_out, g_in) = (angle.cos(), angle.sin());
                    let (a, b) = if i < got2 { (self.xbuf[i * 2], self.xbuf[i * 2 + 1]) } else { (0.0, 0.0) };
                    buf[start + i * 2] = buf[start + i * 2] * g_out + a * g_in;
                    buf[start + i * 2 + 1] = buf[start + i * 2 + 1] * g_out + b * g_in;
                }
                xf.done += got;
            }
            let short = got < need;
            need -= got;
            if short && !self.advance(self.written + (buf.len() / 2) as u64) {
                break;
            }
        }

        let frames = buf.len() / 2;
        if frames > 0 {
            self.dsp.process(&mut buf);
            if let Some(prod) = self.producer.as_mut() {
                if let Ok(mut chunk) = prod.write_chunk(buf.len()) {
                    let (a, b) = chunk.as_mut_slices();
                    let split = a.len();
                    a.copy_from_slice(&buf[..split]);
                    b.copy_from_slice(&buf[split..]);
                    chunk.commit_all();
                    self.written += frames as u64;
                }
            }
        }
        self.chunk = buf;
        frames
    }

    fn check_end(&mut self) {
        if (self.cur.is_none() || self.draining)
            && self.state == PlayState::Playing
            && self.shared.played.load(Ordering::Acquire) >= self.written
        {
            self.cur = None;
            self.draining = false;
            self.shared.active.store(false, Ordering::Relaxed);
            self.shared.paused.store(true, Ordering::SeqCst);
            self.state = PlayState::Stopped;
            self.dirty = true;
        }
    }

    // ── commands ──

    fn save(&mut self) {
        (self.persist)(&self.settings);
        self.dirty = true;
    }

    fn handle(&mut self, cmd: Cmd) {
        if !matches!(cmd, Cmd::Seek(_) | Cmd::Scrub { .. }) {
            self.dirty = true;
        }
        if matches!(
            cmd,
            Cmd::PlayTracks { .. } | Cmd::Enqueue { .. } | Cmd::SetShuffle(_) | Cmd::QueueRemove(_) | Cmd::QueueMove { .. } | Cmd::QueueClear
        ) {
            self.queue_dirty = true;
        }
        match cmd {
            Cmd::PlayTracks { tracks, start } => {
                self.failed.clear();
                self.error = None;
                self.queue.replace(tracks, start);
                if let Some(i) = self.queue.current {
                    self.start_index(i, 0.0);
                }
            }
            Cmd::Enqueue { tracks, next } => self.queue.add(tracks, next),
            Cmd::PlayQid(qid) => {
                if let Some(i) = self.queue.index_of(qid) {
                    self.failed.remove(&qid);
                    self.start_index(i, 0.0);
                }
            }
            Cmd::Play => {
                if self.output.is_none() {
                    self.rebuild_output(); // e.g. after the device was lost
                }
                if self.cur.is_some() {
                    self.set_paused(false);
                } else if let Some(i) = self.queue.current.or(if self.queue.items.is_empty() { None } else { Some(0) }) {
                    self.start_index(i, 0.0);
                }
            }
            Cmd::Pause => {
                if self.cur.is_some() {
                    self.set_paused(true);
                }
            }
            Cmd::Toggle => match self.state {
                PlayState::Playing => self.set_paused(true),
                PlayState::Paused => self.handle(Cmd::Play),
                PlayState::Stopped => self.handle(Cmd::Play),
            },
            Cmd::Stop => self.stop(),
            Cmd::Next => {
                let to = match self.audible() {
                    Some((q, _)) => self.successor(q, true),
                    None => self.queue.current.and_then(|i| self.queue.next_after(i, true)),
                };
                match to {
                    Some(n) => self.start_index(n, 0.0),
                    None => self.stop(),
                }
            }
            Cmd::Prev => {
                let audible = self.audible();
                let from = audible.and_then(|(q, _)| self.queue.index_of(q)).or(self.queue.current);
                let pos = audible.map_or(0.0, |a| a.1);
                match from.and_then(|i| self.queue.prev_before(i)) {
                    Some(p) if pos < 3.0 => self.start_index(p, 0.0),
                    _ => self.seek_to(0.0),
                }
            }
            Cmd::Seek(pos) => self.seek_to(pos),
            Cmd::Scrub { pos, active } => {
                if active {
                    if !self.scrub_active {
                        self.scrub_active = true;
                        self.paused_before_scrub = self.shared.paused.load(Ordering::SeqCst);
                        if self.cur.is_some() {
                            self.shared.paused.store(false, Ordering::SeqCst);
                        }
                    }
                    self.scrub_target = Some(pos);
                } else {
                    // An end without a begin (a quick click) is a plain seek: the pause
                    // state is left alone instead of restoring a stale `paused_before_scrub`.
                    let was_scrubbing = std::mem::take(&mut self.scrub_active);
                    self.scrub_target = None;
                    self.seek_to(pos);
                    if was_scrubbing && self.cur.is_some() {
                        self.set_paused(self.paused_before_scrub);
                    }
                }
            }
            Cmd::SetVolume(v) => {
                let v = v.clamp(0.0, 1.0);
                self.shared.volume.store(v.to_bits(), Ordering::Relaxed);
                self.settings.volume = v;
                self.save();
            }
            Cmd::SetSpeed(s) => {
                self.speed = s.clamp(0.5, 2.0);
                let speed = self.speed;
                if let Some(n) = self.next.as_mut() {
                    n.set_speed(speed);
                }
                if let Some(c) = self.cur.as_mut() {
                    c.set_speed(speed);
                }
                if let Some(c) = self.cur.as_ref() {
                    self.push_segment(self.written, c);
                }
            }
            Cmd::SetShuffle(on) => {
                self.queue.set_shuffle(on);
                self.settings.shuffle = on;
                self.save();
            }
            Cmd::SetRepeat(r) => {
                self.queue.repeat = r;
                self.settings.repeat = r;
                self.save();
            }
            Cmd::SetCrossfade { secs, skip_same_album } => {
                self.settings.crossfade = secs.clamp(0.0, 12.0);
                self.settings.crossfade_skip_same_album = skip_same_album;
                self.save();
            }
            Cmd::QueueRemove(qid) => self.queue.remove(qid),
            Cmd::QueueMove { from, to } => self.queue.move_item(from, to),
            Cmd::QueueClear => {
                self.stop();
                self.queue.clear();
            }
            Cmd::PatchDsp(patch, reply) => {
                patch.apply(&mut self.settings.dsp);
                self.dsp.configure(self.settings.dsp.clone(), self.out_rate);
                self.dsp_revision += 1;
                self.save();
                let _ = reply.send(DspAck { dsp: self.settings.dsp.clone(), dsp_revision: self.dsp_revision });
            }
            Cmd::SetOutput(cfg) => {
                self.settings.output = cfg;
                self.error = None;
                self.unsupported_rates.clear();
                self.rebuild_output();
                self.save();
            }
        }
    }

    /// Only claimed when every stage is provably transparent: exclusive output, no
    /// resampling, speed, DSP, volume or crossfade, a PCM source (DSD is converted) with at
    /// most two channels (more are downmixed), and an output that carries the source's bit
    /// depth exactly. Unknown bit depth (lossy decoders) never qualifies.
    fn bit_perfect(&self) -> bool {
        let (Some(cur), Some(out)) = (self.cur.as_ref(), self.output.as_ref()) else { return false };
        let t = &cur.track;
        let dsd = Path::new(&t.path).extension().is_some_and(|e| e.eq_ignore_ascii_case("dsf"));
        out.info.exclusive
            && cur.resampler.is_none()
            && cur.speed == 1.0
            && self.xfade.is_none()
            && self.dsp.is_transparent()
            && self.settings.volume >= 1.0
            && !dsd
            && t.channels <= 2
            && t.bit_depth.is_some_and(|b| b <= out.info.exact_bits)
    }

    fn publish(&mut self) {
        self.dirty = false;
        self.revision += 1;
        let queue_changed = std::mem::take(&mut self.queue_dirty);
        if queue_changed {
            self.queue_revision += 1;
        }
        let cur = self.cur.as_ref();
        let resampling = cur.is_some_and(|c| c.resampler.is_some());
        let snap = PlayerSnapshot {
            state: self.state,
            queue: queue_changed.then(|| self.queue.items.clone()),
            queue_revision: self.queue_revision,
            current_qid: cur.map(|c| c.qid),
            shuffle: self.queue.shuffle,
            repeat: self.queue.repeat,
            volume: self.settings.volume,
            speed: self.speed,
            crossfade: self.settings.crossfade,
            crossfade_skip_same_album: self.settings.crossfade_skip_same_album,
            output: self.output.as_ref().map(|o| o.info.clone()),
            output_config: self.settings.output.clone(),
            source_rate: cur.map(|c| c.src_rate),
            resampling,
            bit_perfect: self.bit_perfect(),
            dsp: self.dsp.settings().clone(),
            dsp_revision: self.dsp_revision,
            error: self.error.clone(),
            revision: self.revision,
        };
        (self.emit)(&snap);
        let mut stored = self.snap.lock();
        let queue = if queue_changed { snap.queue.clone() } else { stored.take().and_then(|s| s.queue) };
        *stored = Some(PlayerSnapshot { queue, ..snap });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests::track_for;
    use std::path::PathBuf;

    struct FixtureSource { left: usize }
    impl Source for FixtureSource {
        fn sample_rate(&self) -> u32 { 48000 }
        fn duration(&self) -> Option<f64> { None }
        fn seek(&mut self, _: f64) -> Result<()> { Ok(()) }
        fn read(&mut self, out: &mut Vec<f32>, max: usize) -> usize {
            let n = self.left.min(max); self.left -= n; out.extend(std::iter::repeat_n(0.2, n * 2)); n
        }
    }
    fn fixture(frames: usize, repeat: Repeat) -> Core {
        let (_tx, rx) = unbounded();
        let mut c = Core::new(rx, Arc::new(Shared::new(1.0)), Default::default(), Arc::new(|_| {}), Arc::new(|_| {}), EngineSettings::default());
        c.queue.replace(vec![track_for(&PathBuf::from("fixture.wav"))], 0);
        c.queue.repeat = repeat;
        let item = c.queue.items[0].clone();
        c.cur = Some(Deck { qid: item.qid, track: item.track, source: Box::new(FixtureSource { left: frames }),
            src_rate: 48000, out_rate: 48000, speed: 1.0, stretch: None, resampler: None,
            buf: vec![], buf_pos: 0, src_tmp: vec![], stage: vec![], src_eof: false, done: false,
            out_pos: 0.0, duration: frames as f64 / 48000.0, fade_in: 0 });
        c.producer = Some(RingBuffer::new(4096).0);
        c.output = Some(OutputHandle::test_handle());
        c.set_paused(false);
        c
    }

    #[test]
    fn empty_repeat_returns_to_command_loop() {
        for repeat in [Repeat::One, Repeat::All] {
            let (tx, rx) = std::sync::mpsc::channel();
            std::thread::spawn(move || {
                let mut c = fixture(0, repeat);
                // A successful preload that also contains no frames.
                c.next = fixture(0, repeat).cur;
                assert_eq!(c.render(), 0);
                c.check_end();
                c.handle(Cmd::Pause);
                tx.send(c.state).unwrap();
            });
            assert_eq!(rx.recv_timeout(Duration::from_secs(2)).unwrap(), PlayState::Stopped);
        }
    }

    #[test]
    fn last_track_tail_can_pause_and_resume_without_reopening() {
        let mut c = fixture(100, Repeat::Off);
        assert_eq!(c.render(), 100);
        assert!(c.draining);
        let before = c.cur.as_ref().unwrap().out_pos;
        c.handle(Cmd::Pause); assert_eq!(c.state, PlayState::Paused);
        c.handle(Cmd::Play); assert_eq!(c.state, PlayState::Playing);
        assert_eq!(c.cur.as_ref().unwrap().out_pos, before);
        assert!(c.draining);
        c.handle(Cmd::Toggle); assert_eq!(c.state, PlayState::Paused);
        c.handle(Cmd::Toggle); assert_eq!(c.state, PlayState::Playing);
        c.shared.submitted.store(c.written, Ordering::SeqCst);
        c.check_end(); assert_eq!(c.state, PlayState::Playing, "submission is not playback completion");
        c.shared.played.store(c.written, Ordering::SeqCst);
        c.check_end(); assert_eq!(c.state, PlayState::Stopped);
    }

    #[test]
    fn rate_switch_waits_for_playback_clock_not_submission() {
        let mut c = fixture(100, Repeat::Off);
        c.rate_switch = true; c.written = 480;
        c.shared.submitted.store(480, Ordering::SeqCst);
        c.shared.played.store(240, Ordering::SeqCst);
        assert!(!c.pump()); assert!(c.rate_switch);
    }
}

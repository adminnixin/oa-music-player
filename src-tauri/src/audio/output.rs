//! Device output. Everything in `Renderer::render` runs on the real-time audio thread:
//! no locks, no allocation (after warm-up), no syscalls. It pops stereo frames from the
//! lock-free ring, applies pause/volume ramps, and taps pre-volume samples for analysis.
//!
//! Backends:
//! - **cpal** shared mode (WASAPI shared / CoreAudio / ALSA), OS mixer does the rest.
//! - **WASAPI exclusive** (Windows): raw event-driven IAudioClient at the track's native
//!   sample rate with integer formats. With DSP/volume neutral this is bit-perfect.

use anyhow::{anyhow, Result};
use parking_lot::Mutex;
use rtrb::{Consumer, Producer};
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::Duration;

/// Maps a range of device frames to a position inside a queue item.
#[derive(Clone, Debug)]
pub struct Segment {
    /// Device frame index (in `Shared::played` units) where this segment starts.
    pub start: u64,
    pub qid: u64,
    /// Track position (seconds) at `start`.
    pub pos: f64,
    pub duration: f64,
    /// Playback speed (source seconds per device second).
    pub speed: f64,
    pub rate: u32,
}

/// State shared between the engine, device and analysis threads.
pub struct Shared {
    pub paused: AtomicBool,
    pub flush_req: AtomicBool,
    /// Audio frames confirmed/estimated audible from the backend playback clock.
    pub played: AtomicU64,
    /// Audio frames removed from the ring, not necessarily played by the device.
    pub submitted: AtomicU64,
    pub volume: AtomicU32,
    pub device_rate: AtomicU32,
    pub underruns: AtomicU64,
    /// Engine has audio it expects to be playing (used for underrun accounting).
    pub active: AtomicBool,
    pub segments: Mutex<VecDeque<Segment>>,
    /// Hand-off slot for a new analysis tap after the output is rebuilt.
    pub tap_rx: Mutex<Option<Consumer<f32>>>,
    /// Set by a device thread when its stream dies (unplugged, invalidated); the engine
    /// takes it, reports the failure and tries to reopen.
    pub device_lost: AtomicBool,
}

impl Shared {
    pub fn new(volume: f32) -> Self {
        Self {
            paused: AtomicBool::new(true),
            flush_req: AtomicBool::new(false),
            played: AtomicU64::new(0),
            submitted: AtomicU64::new(0),
            volume: AtomicU32::new(volume.to_bits()),
            device_rate: AtomicU32::new(48_000),
            underruns: AtomicU64::new(0),
            active: AtomicBool::new(false),
            segments: Mutex::new(VecDeque::new()),
            tap_rx: Mutex::new(None),
            device_lost: AtomicBool::new(false),
        }
    }

    pub fn volume(&self) -> f32 {
        f32::from_bits(self.volume.load(Ordering::Relaxed))
    }

    /// The segment currently audible and its position according to the backend clock.
    pub fn locate(&self) -> Option<(Segment, f64)> {
        let played = self.played.load(Ordering::Acquire);
        let segs = self.segments.lock();
        let s = segs.iter().rev().find(|s| s.start <= played)?;
        let p = s.pos + (played - s.start) as f64 / s.rate as f64 * s.speed;
        let p = if s.duration > 0.0 { p.clamp(0.0, s.duration) } else { p.max(0.0) };
        Some((s.clone(), p))
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OutputConfig {
    /// Device friendly name; None = system default.
    pub device: Option<String>,
    /// WASAPI exclusive mode (Windows only).
    pub exclusive: bool,
    /// Follow the track's native sample rate (reopen the device on rate changes).
    pub rate_lock: bool,
}

impl Default for OutputConfig {
    fn default() -> Self {
        Self { device: None, exclusive: false, rate_lock: true }
    }
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct OutputInfo {
    pub device: String,
    pub sample_rate: u32,
    pub channels: u16,
    pub exclusive: bool,
    pub format: String,
    /// Bits per sample the path carries exactly (the engine works in f32, so at most 24);
    /// 0 when the OS mixer sits in between (shared mode).
    pub exact_bits: u8,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    pub name: String,
    pub is_default: bool,
}

pub struct OutputHandle {
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
    pub info: OutputInfo,
}

#[cfg(test)]
impl OutputHandle {
    pub(crate) fn test_handle() -> Self {
        Self { stop: Arc::new(AtomicBool::new(false)), thread: None, info: OutputInfo {
            device: "test".into(), sample_rate: 48000, channels: 2, exclusive: false, format: "test".into(), exact_bits: 0,
        } }
    }
}

impl Drop for OutputHandle {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(t) = self.thread.take() {
            t.thread().unpark();
            let _ = t.join();
        }
    }
}

/// Cancels every failed startup. A separate reaper owns the join while a slow OS
/// driver returns, so timeout never turns into an unbounded join on the engine.
fn await_output(
    ready: mpsc::Receiver<Result<OutputInfo>>, stop: Arc<AtomicBool>, thread: JoinHandle<()>, timeout: Duration,
) -> Result<OutputHandle> {
    let result = ready.recv_timeout(timeout).map_err(|_| anyhow!("output_open_timeout")).and_then(|r| r);
    match result {
        Ok(info) => Ok(OutputHandle { stop, thread: Some(thread), info }),
        Err(e) => {
            stop.store(true, Ordering::SeqCst);
            thread.thread().unpark();
            let _ = std::thread::Builder::new().name("audio-out-reaper".into()).spawn(move || { let _ = thread.join(); });
            Err(e)
        }
    }
}

struct PlaybackSpan { at: f64, frames: usize, end: u64 }

/// Maps hardware time (including silence) back to the audio-only queue timeline.
/// Submission alone cannot advance playback or complete a rate-switch drain.
struct PlaybackClock {
    spans: VecDeque<PlaybackSpan>,
    rate: f64,
}

impl PlaybackClock {
    fn new(rate: u32) -> Self { Self { spans: VecDeque::with_capacity(256), rate: rate as f64 } }

    fn submit(&mut self, at: f64, frames: usize, end: u64) {
        if frames > 0 { self.spans.push_back(PlaybackSpan { at, frames, end }); }
    }

    fn update(&mut self, now: f64, shared: &Shared) {
        while let Some(s) = self.spans.front() {
            if now < s.at { break; }
            let audible = (((now - s.at) * self.rate).floor() as usize).min(s.frames);
            shared.played.fetch_max(s.end - (s.frames - audible) as u64, Ordering::AcqRel);
            if audible < s.frames { break; }
            self.spans.pop_front();
        }
    }
}

const FLUSH_FADE: usize = 96;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn submission_does_not_complete_playback_before_device_time() {
        let shared = Shared::new(1.0);
        let mut clock = PlaybackClock::new(48000);
        shared.submitted.store(480, Ordering::SeqCst);
        clock.submit(0.010, 480, 480);
        clock.update(0.005, &shared);
        assert_eq!(shared.played.load(Ordering::SeqCst), 0);
        clock.update(0.015, &shared);
        let heard = shared.played.load(Ordering::SeqCst);
        assert!((239..=240).contains(&heard));
        clock.update(0.021, &shared);
        assert_eq!(shared.played.load(Ordering::SeqCst), 480);
        // Paused/silent callbacks advance device time without inventing music frames.
        clock.update(10.0, &shared);
        assert_eq!(shared.played.load(Ordering::SeqCst), 480);
        clock.submit(10.010, 480, 960);
        clock.update(10.005, &shared);
        assert_eq!(shared.played.load(Ordering::SeqCst), 480, "silence between buffers is not music progress");
        clock.update(10.021, &shared);
        assert_eq!(shared.played.load(Ordering::SeqCst), 960);
    }

    #[test]
    fn timeout_cancels_and_reaps_a_late_device_open() {
        let stop = Arc::new(AtomicBool::new(false));
        let worker_stop = stop.clone();
        let (ready_tx, ready_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let (done_tx, done_rx) = mpsc::channel();
        let thread = std::thread::spawn(move || {
            release_rx.recv().unwrap();
            assert!(worker_stop.load(Ordering::SeqCst));
            assert!(ready_tx.send(Err(anyhow!("cancelled"))).is_err());
            done_tx.send(()).unwrap();
        });
        assert!(await_output(ready_rx, stop.clone(), thread, Duration::from_millis(10)).is_err());
        assert!(stop.load(Ordering::SeqCst));
        release_tx.send(()).unwrap();
        done_rx.recv_timeout(Duration::from_secs(2)).unwrap();
    }

    #[test]
    fn setup_error_also_cancels_the_worker() {
        let stop = Arc::new(AtomicBool::new(false));
        let (tx, rx) = mpsc::channel();
        let thread = std::thread::spawn(move || { tx.send(Err(anyhow!("setup failed"))).unwrap(); });
        assert!(await_output(rx, stop.clone(), thread, Duration::from_secs(1)).is_err());
        assert!(stop.load(Ordering::SeqCst));
    }

    #[test]
    fn renderer_counts_submitted_frames_separately() {
        let (mut p, c) = rtrb::RingBuffer::new(2048);
        let (tap, _) = rtrb::RingBuffer::new(2048);
        let shared = Arc::new(Shared::new(1.0));
        shared.paused.store(false, Ordering::SeqCst);
        for _ in 0..960 { p.push(0.5).unwrap(); }
        let mut r = Renderer::new(c, tap, shared.clone());
        assert_eq!(r.render(&mut [0.0; 960]), 480);
        assert_eq!(shared.submitted.load(Ordering::SeqCst), 480);
        assert_eq!(shared.played.load(Ordering::SeqCst), 0);
    }
}

pub struct Renderer {
    cons: Consumer<f32>,
    tap: Producer<f32>,
    shared: Arc<Shared>,
    gain: f32,
    gain_step: f32,
    vol: f32,
}

impl Renderer {
    pub fn new(cons: Consumer<f32>, tap: Producer<f32>, shared: Arc<Shared>) -> Self {
        let vol = shared.volume();
        Self { cons, tap, shared, gain: 0.0, gain_step: 1.0 / 480.0, vol }
    }

    fn set_rate(&mut self, rate: u32) {
        // ~8 ms pause/resume ramp
        self.gain_step = 1.0 / (rate as f32 * 0.008);
    }

    /// Fill `out` (interleaved stereo) with the next frames.
    pub fn render(&mut self, out: &mut [f32]) -> usize {
        let frames = out.len() / 2;
        let shared = &*self.shared;

        if shared.flush_req.load(Ordering::Acquire) {
            // Short fade over what is queued, then drop everything (seek / track jump).
            let avail = self.cons.slots() / 2;
            let fade = avail.min(FLUSH_FADE).min(frames);
            if let Ok(chunk) = self.cons.read_chunk(fade * 2) {
                let (a, b) = chunk.as_slices();
                for (i, s) in a.iter().chain(b.iter()).enumerate() {
                    let g = 1.0 - (i / 2) as f32 / fade.max(1) as f32;
                    out[i] = s * g * self.gain * self.vol;
                }
                chunk.commit_all();
            }
            out[fade * 2..].fill(0.0);
            let rest = self.cons.slots();
            if let Ok(chunk) = self.cons.read_chunk(rest) {
                chunk.commit_all();
            }
            shared.submitted.fetch_add((fade + rest / 2) as u64, Ordering::AcqRel);
            shared.flush_req.store(false, Ordering::Release);
            return fade;
        }

        let paused = shared.paused.load(Ordering::Relaxed);
        if paused && self.gain <= 0.0 {
            out.fill(0.0);
            return 0;
        }
        let target = if paused { 0.0 } else { 1.0 };
        let vol_target = shared.volume();
        let avail = self.cons.slots() / 2;
        let n = avail.min(frames);
        let mut consumed = 0;
        if let Ok(chunk) = self.cons.read_chunk(n * 2) {
            let (a, b) = chunk.as_slices();
            let mut it = a.iter().chain(b.iter());
            for i in 0..n {
                let l = *it.next().unwrap_or(&0.0);
                let r = *it.next().unwrap_or(&0.0);
                if self.gain != target {
                    self.gain = if target > self.gain {
                        (self.gain + self.gain_step).min(1.0)
                    } else {
                        (self.gain - self.gain_step).max(0.0)
                    };
                }
                if self.vol != vol_target {
                    let d = vol_target - self.vol;
                    self.vol = if d.abs() < 1e-5 { vol_target } else { self.vol + d * 0.002 };
                }
                let _ = self.tap.push(l);
                let _ = self.tap.push(r);
                let g = self.gain * self.vol;
                out[i * 2] = l * g;
                out[i * 2 + 1] = r * g;
                consumed = i + 1;
                if paused && self.gain <= 0.0 {
                    break;
                }
            }
            chunk.commit(consumed * 2);
        }
        out[consumed * 2..].fill(0.0);
        if consumed < frames && !paused && shared.active.load(Ordering::Relaxed) {
            shared.underruns.fetch_add(1, Ordering::Relaxed);
        }
        shared.submitted.fetch_add(consumed as u64, Ordering::AcqRel);
        consumed
    }
}

pub fn list_devices() -> Vec<DeviceInfo> {
    use cpal::traits::{DeviceTrait, HostTrait};
    let host = cpal::default_host();
    let default = host.default_output_device().and_then(|d| d.name().ok());
    host.output_devices()
        .map(|devs| {
            devs.filter_map(|d| d.name().ok())
                .map(|name| DeviceInfo { is_default: Some(&name) == default.as_ref(), name })
                .collect()
        })
        .unwrap_or_default()
}

/// Open the output. `rate` is the preferred sample rate (the track's native rate).
pub fn start(
    cfg: &OutputConfig,
    rate: Option<u32>,
    cons: Consumer<f32>,
    tap: Producer<f32>,
    shared: Arc<Shared>,
) -> Result<OutputHandle> {
    let renderer = Renderer::new(cons, tap, shared);
    #[cfg(windows)]
    if cfg.exclusive {
        return wasapi_exclusive::start(cfg, rate, renderer);
    }
    start_cpal(cfg, rate, renderer)
}

fn start_cpal(cfg: &OutputConfig, rate: Option<u32>, mut renderer: Renderer) -> Result<OutputHandle> {
    use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
    use cpal::SampleFormat;

    let stop = Arc::new(AtomicBool::new(false));
    let stop_t = stop.clone();
    let (ready_tx, ready_rx) = mpsc::channel::<Result<OutputInfo>>();
    let want_device = cfg.device.clone();
    let rate_lock = cfg.rate_lock;

    let thread = std::thread::Builder::new()
        .name("audio-out".into())
        .spawn(move || {
            let setup = (|| -> Result<(cpal::Stream, OutputInfo)> {
                let host = cpal::default_host();
                let device = want_device
                    .as_ref()
                    .and_then(|name| {
                        host.output_devices().ok()?.find(|d| d.name().ok().as_deref() == Some(name))
                    })
                    .or_else(|| host.default_output_device())
                    .ok_or_else(|| anyhow!("no output device"))?;
                let default = device.default_output_config()?;
                let fmt = default.sample_format();
                let mut sc = default.config();
                if let (Some(r), true) = (rate, rate_lock) {
                    let ok = device.supported_output_configs()?.any(|c| {
                        c.channels() == sc.channels
                            && c.sample_format() == fmt
                            && c.min_sample_rate().0 <= r
                            && c.max_sample_rate().0 >= r
                    });
                    if ok {
                        sc.sample_rate = cpal::SampleRate(r);
                    }
                }
                renderer.set_rate(sc.sample_rate.0);
                let channels = sc.channels as usize;
                let info = OutputInfo {
                    device: device.name().unwrap_or_default(),
                    sample_rate: sc.sample_rate.0,
                    channels: sc.channels,
                    exclusive: false,
                    format: format!("{fmt:?} shared"),
                    exact_bits: 0,
                };

                fn build<T>(
                    device: &cpal::Device,
                    sc: &cpal::StreamConfig,
                    channels: usize,
                    mut renderer: Renderer,
                ) -> Result<cpal::Stream>
                where
                    T: cpal::SizedSample + cpal::FromSample<f32>,
                {
                    let shared = renderer.shared.clone();
                    let mut scratch = vec![0f32; 16384];
                    let mut clock = PlaybackClock::new(sc.sample_rate.0);
                    let mut origin = None;
                    let stream = device.build_output_stream(
                        sc,
                        move |data: &mut [T], info: &cpal::OutputCallbackInfo| {
                            let time = info.timestamp();
                            let base = *origin.get_or_insert(time.callback);
                            let now = time.callback.duration_since(&base).unwrap_or_default().as_secs_f64();
                            let at = time.playback.duration_since(&base).unwrap_or_default().as_secs_f64();
                            clock.update(now, &renderer.shared);
                            let frames = data.len() / channels;
                            if scratch.len() < frames * 2 {
                                scratch.resize(frames * 2, 0.0);
                            }
                            let buf = &mut scratch[..frames * 2];
                            let consumed = renderer.render(buf);
                            clock.submit(at, consumed, renderer.shared.submitted.load(Ordering::Acquire));
                            for (f, out) in data.chunks_exact_mut(channels).enumerate() {
                                let (l, r) = (buf[f * 2], buf[f * 2 + 1]);
                                if channels == 1 {
                                    out[0] = T::from_sample((l + r) * 0.5);
                                    continue;
                                }
                                out[0] = T::from_sample(l);
                                out[1] = T::from_sample(r);
                                for s in &mut out[2..] {
                                    *s = T::EQUILIBRIUM;
                                }
                            }
                        },
                        move |e| {
                            eprintln!("[audio] stream error: {e}");
                            shared.device_lost.store(true, Ordering::SeqCst);
                        },
                        None,
                    )?;
                    Ok(stream)
                }

                let stream = match fmt {
                    SampleFormat::F32 => build::<f32>(&device, &sc, channels, renderer)?,
                    SampleFormat::I16 => build::<i16>(&device, &sc, channels, renderer)?,
                    SampleFormat::I32 => build::<i32>(&device, &sc, channels, renderer)?,
                    SampleFormat::U16 => build::<u16>(&device, &sc, channels, renderer)?,
                    other => return Err(anyhow!("unsupported sample format {other:?}")),
                };
                if stop_t.load(Ordering::SeqCst) { return Err(anyhow!("output_open_cancelled")); }
                stream.play()?;
                Ok((stream, info))
            })();
            match setup {
                Ok((stream, info)) => {
                    if stop_t.load(Ordering::SeqCst) || ready_tx.send(Ok(info)).is_err() { return; }
                    while !stop_t.load(Ordering::SeqCst) {
                        std::thread::park_timeout(Duration::from_millis(200));
                    }
                    drop(stream);
                }
                Err(e) => {
                    let _ = ready_tx.send(Err(e));
                }
            }
        })?;

    await_output(ready_rx, stop, thread, Duration::from_secs(5))
}

#[cfg(windows)]
mod wasapi_exclusive {
    use super::*;
    use wasapi::{
        calculate_period_100ns, get_default_device, initialize_mta, DeviceCollection, Direction,
        SampleType, StreamMode, WaveFormat,
    };

    #[derive(Clone, Copy)]
    enum Fmt {
        I32 { valid: usize },
        I24,
        I16,
        F32,
    }

    impl Fmt {
        fn wave(self, rate: u32) -> WaveFormat {
            let r = rate as usize;
            match self {
                Fmt::I32 { valid } => WaveFormat::new(32, valid, &SampleType::Int, r, 2, None),
                Fmt::I24 => WaveFormat::new(24, 24, &SampleType::Int, r, 2, None),
                Fmt::I16 => WaveFormat::new(16, 16, &SampleType::Int, r, 2, None),
                Fmt::F32 => WaveFormat::new(32, 32, &SampleType::Float, r, 2, None),
            }
        }
        fn label(self) -> &'static str {
            match self {
                Fmt::I32 { valid: 24 } => "24-in-32 bit int",
                Fmt::I32 { .. } => "32 bit int",
                Fmt::I24 => "24 bit int",
                Fmt::I16 => "16 bit int",
                Fmt::F32 => "32 bit float",
            }
        }
        /// f32 -> device bytes. Integer conversion is exact for 16/24-bit sources.
        fn encode(self, src: &[f32], dst: &mut Vec<u8>) {
            dst.clear();
            match self {
                Fmt::I32 { .. } => {
                    for &s in src {
                        let v = (s as f64 * 2147483648.0).round().clamp(-2147483648.0, 2147483647.0) as i32;
                        dst.extend_from_slice(&v.to_le_bytes());
                    }
                }
                Fmt::I24 => {
                    for &s in src {
                        let v = (s as f64 * 8388608.0).round().clamp(-8388608.0, 8388607.0) as i32;
                        dst.extend_from_slice(&v.to_le_bytes()[..3]);
                    }
                }
                Fmt::I16 => {
                    for &s in src {
                        let v = (s * 32768.0).round().clamp(-32768.0, 32767.0) as i16;
                        dst.extend_from_slice(&v.to_le_bytes());
                    }
                }
                Fmt::F32 => {
                    for &s in src {
                        dst.extend_from_slice(&s.to_le_bytes());
                    }
                }
            }
        }
    }

    pub fn start(cfg: &OutputConfig, rate: Option<u32>, mut renderer: Renderer) -> Result<OutputHandle> {
        let stop = Arc::new(AtomicBool::new(false));
        let stop_t = stop.clone();
        let (ready_tx, ready_rx) = mpsc::channel::<Result<OutputInfo>>();
        let want_device = cfg.device.clone();

        let thread = std::thread::Builder::new()
            .name("audio-out-excl".into())
            .spawn(move || {
                let _ = initialize_mta();
                let setup = (|| -> Result<_> {
                    let device = match &want_device {
                        Some(name) => DeviceCollection::new(&Direction::Render)?.get_device_with_name(name)?,
                        None => get_default_device(&Direction::Render)?,
                    };
                    let name = device.get_friendlyname().unwrap_or_default();
                    let mut client = device.get_iaudioclient()?;
                    let mix_rate = client.get_mixformat()?.get_samplespersec();
                    let mut rates = vec![];
                    if let Some(r) = rate {
                        rates.push(r);
                    }
                    rates.push(mix_rate);
                    let fmts = [Fmt::I32 { valid: 24 }, Fmt::I24, Fmt::I32 { valid: 32 }, Fmt::F32, Fmt::I16];
                    let mut chosen = None;
                    'outer: for &r in &rates {
                        for &f in &fmts {
                            if let Ok(wf) = client.is_supported_exclusive_with_quirks(&f.wave(r)) {
                                chosen = Some((r, f, wf));
                                break 'outer;
                            }
                        }
                    }
                    let (sr, fmt, wf) = chosen.ok_or_else(|| anyhow!("device rejects all exclusive formats"))?;
                    let (def_period, _min) = client.get_device_period()?;
                    let period = client.calculate_aligned_period_near(def_period, Some(128), &wf)?;
                    let mode = StreamMode::EventsExclusive { period_hns: period };
                    if client.initialize_client(&wf, &Direction::Render, &mode).is_err() {
                        // AUDCLNT_E_BUFFER_SIZE_NOT_ALIGNED recovery, per the WASAPI docs.
                        let frames = client.get_buffer_size()?;
                        let aligned = calculate_period_100ns(frames as i64, sr as i64);
                        client = device.get_iaudioclient()?;
                        client.initialize_client(
                            &wf,
                            &Direction::Render,
                            &StreamMode::EventsExclusive { period_hns: aligned },
                        )?;
                    }
                    let event = client.set_get_eventhandle()?;
                    let render = client.get_audiorenderclient()?;
                    let clock = client.get_audioclock()?;
                    let frequency = clock.get_frequency()?;
                    if frequency == 0 { return Err(anyhow!("invalid device clock")); }
                    let info = OutputInfo {
                        device: name,
                        sample_rate: sr,
                        channels: 2,
                        exclusive: true,
                        format: format!("{} exclusive", fmt.label()),
                        exact_bits: if matches!(fmt, Fmt::I16) { 16 } else { 24 },
                    };
                    Ok((client, render, event, clock, frequency, fmt, info))
                })();
                let (client, render, event, clock, frequency, fmt, info) = match setup {
                    Ok(v) => v,
                    Err(e) => {
                        let _ = ready_tx.send(Err(e));
                        return;
                    }
                };
                renderer.set_rate(info.sample_rate);
                if stop_t.load(Ordering::SeqCst) { return; }
                let rate = info.sample_rate;
                let mut timeline = PlaybackClock::new(rate);
                let mut device_written = 0u64;
                let mut fbuf: Vec<f32> = Vec::with_capacity(8192);
                let mut bytes: Vec<u8> = Vec::with_capacity(32768);
                // Pre-roll one buffer of silence, then start.
                if let Ok(n) = client.get_buffer_size() {
                    fbuf.clear();
                    fbuf.resize(n as usize * 2, 0.0);
                    fmt.encode(&fbuf, &mut bytes);
                    if let Err(e) = render.write_to_device(n as usize, &bytes, None) {
                        let _ = ready_tx.send(Err(e.into()));
                        return;
                    }
                    device_written = n as u64;
                }
                if stop_t.load(Ordering::SeqCst) { return; }
                if let Err(e) = client.start_stream() {
                    let _ = ready_tx.send(Err(e.into()));
                    return;
                }
                if stop_t.load(Ordering::SeqCst) || ready_tx.send(Ok(info)).is_err() {
                    let _ = client.stop_stream();
                    return;
                }
                let shared = renderer.shared.clone();
                while !stop_t.load(Ordering::SeqCst) {
                    // A healthy exclusive stream signals every period even while paused, so a
                    // timeout falls through: querying the client is how an unplugged or
                    // invalidated device shows up.
                    let _ = event.wait_for_event(500);
                    if stop_t.load(Ordering::SeqCst) {
                        break;
                    }
                    match clock.get_position() {
                        Ok((pos, _)) => {
                            let now = pos as f64 / frequency as f64;
                            timeline.update(now, &shared);
                            // After an underrun the device clock can be ahead of our
                            // writes. Newly submitted audio cannot start in the past.
                            device_written = device_written.max((now * rate as f64).ceil() as u64);
                        }
                        Err(_) => { shared.device_lost.store(true, Ordering::SeqCst); break; }
                    }
                    let frames = match client.get_available_space_in_frames() {
                        Ok(n) => n as usize,
                        Err(e) => {
                            eprintln!("[audio] exclusive device lost: {e}");
                            shared.device_lost.store(true, Ordering::SeqCst);
                            break;
                        }
                    };
                    if frames == 0 {
                        continue;
                    }
                    fbuf.clear();
                    fbuf.resize(frames * 2, 0.0);
                    let consumed = renderer.render(&mut fbuf);
                    fmt.encode(&fbuf, &mut bytes);
                    if let Err(e) = render.write_to_device(frames, &bytes, None) {
                        eprintln!("[audio] exclusive write failed: {e}");
                        shared.device_lost.store(true, Ordering::SeqCst);
                        break;
                    }
                    timeline.submit(device_written as f64 / rate as f64, consumed, shared.submitted.load(Ordering::Acquire));
                    device_written += frames as u64;
                }
                let _ = client.stop_stream();
            })?;

        await_output(ready_rx, stop, thread, Duration::from_secs(5))
    }
}

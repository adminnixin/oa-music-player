//! Real-time analysis thread, 60 frames per second:
//! - 8192-pt Hann FFT folded into 96 log-spaced bands (20 Hz - 20 kHz, dBFS)
//! - vectorscope point cloud (last 512 frames, decimated) + phase correlation
//! - sample peak and 300 ms RMS per channel (dBFS)
//! - EBU R128 / ITU-R BS.1770-4 loudness: momentary (400 ms), short-term (3 s),
//!   integrated (gated) LUFS, K-weighted
//! - playback position resolved from the device frame counter and segment map

use parking_lot::Mutex;
use rtrb::Consumer;
use rustfft::{num_complex::Complex, Fft, FftPlanner};
use serde::Serialize;
use std::collections::VecDeque;
use std::f64::consts::PI;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::ipc::Channel;

use super::output::Shared;

const FFT_N: usize = 8192;
const BANDS: usize = 96;
const SCOPE_POINTS: usize = 256;

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AnalysisFrame {
    pub qid: Option<u64>,
    pub position: f64,
    pub duration: f64,
    pub spectrum: Vec<f32>,
    /// Interleaved x,y pairs already rotated 45 degrees (M/S), range roughly -1..1.
    pub scope: Vec<f32>,
    pub correlation: f32,
    pub peak: [f32; 2],
    pub rms: [f32; 2],
    pub lufs_m: f32,
    pub lufs_s: f32,
    pub lufs_i: f32,
    pub sample_rate: u32,
    pub underruns: u64,
}

pub type Subscribers = Arc<Mutex<Vec<Channel<AnalysisFrame>>>>;

/// Two cascaded biquads implementing the BS.1770 K-weighting filter at any sample rate
/// (coefficients derived as in libebur128).
struct KWeight {
    c: [[f64; 5]; 2],
    z: [[[f64; 2]; 2]; 2],
}

impl KWeight {
    fn new(fs: f64) -> Self {
        // Stage 1: high shelf
        let f0 = 1681.974450955533;
        let g = 3.999843853973347;
        let q = 0.7071752369554196;
        let k = (PI * f0 / fs).tan();
        let vh = 10f64.powf(g / 20.0);
        let vb = vh.powf(0.4996667741545416);
        let a0 = 1.0 + k / q + k * k;
        let s1 = [
            (vh + vb * k / q + k * k) / a0,
            2.0 * (k * k - vh) / a0,
            (vh - vb * k / q + k * k) / a0,
            2.0 * (k * k - 1.0) / a0,
            (1.0 - k / q + k * k) / a0,
        ];
        // Stage 2: RLB high-pass
        let f0 = 38.13547087602444;
        let q = 0.5003270373238773;
        let k = (PI * f0 / fs).tan();
        let a0 = 1.0 + k / q + k * k;
        let s2 = [1.0, -2.0, 1.0, 2.0 * (k * k - 1.0) / a0, (1.0 - k / q + k * k) / a0];
        Self { c: [s1, s2], z: [[[0.0; 2]; 2]; 2] }
    }

    #[inline]
    fn tick(&mut self, ch: usize, x: f64) -> f64 {
        let mut v = x;
        for s in 0..2 {
            let c = &self.c[s];
            let z = &mut self.z[s][ch];
            let y = c[0] * v + z[0];
            z[0] = c[1] * v - c[3] * y + z[1];
            z[1] = c[2] * v - c[4] * y;
            v = y;
        }
        v
    }
}

pub(crate) struct Loudness {
    fs: u32,
    kw: KWeight,
    /// Sum of K-weighted squares (L+R) per 100 ms block.
    blocks: VecDeque<f64>,
    acc: f64,
    acc_n: usize,
    block_len: usize,
    /// Gating blocks (400 ms, 75% overlap) energies for integrated loudness.
    gated: Vec<f64>,
}

impl Loudness {
    pub(crate) fn new(fs: u32) -> Self {
        Self {
            fs,
            kw: KWeight::new(fs as f64),
            blocks: VecDeque::with_capacity(32),
            acc: 0.0,
            acc_n: 0,
            block_len: (fs / 10) as usize,
            gated: Vec::new(),
        }
    }

    pub(crate) fn reset_integrated(&mut self) {
        self.gated.clear();
    }

    pub(crate) fn push(&mut self, l: f32, r: f32) {
        let yl = self.kw.tick(0, l as f64);
        let yr = self.kw.tick(1, r as f64);
        self.acc += yl * yl + yr * yr;
        self.acc_n += 1;
        if self.acc_n >= self.block_len {
            self.blocks.push_back(self.acc / self.block_len as f64);
            if self.blocks.len() > 30 {
                self.blocks.pop_front();
            }
            self.acc = 0.0;
            self.acc_n = 0;
            if self.blocks.len() >= 4 {
                let e = self.window(4);
                if e > 0.0 {
                    self.gated.push(e);
                }
            }
        }
    }

    pub(crate) fn window(&self, n: usize) -> f64 {
        let n = n.min(self.blocks.len()).max(1);
        self.blocks.iter().rev().take(n).sum::<f64>() / n as f64
    }

    pub(crate) fn lufs(e: f64) -> f32 {
        if e <= 1e-12 { -99.0 } else { (-0.691 + 10.0 * e.log10()) as f32 }
    }

    pub(crate) fn momentary(&self) -> f32 {
        Self::lufs(self.window(4))
    }

    pub(crate) fn short_term(&self) -> f32 {
        Self::lufs(self.window(30))
    }

    pub(crate) fn integrated(&self) -> f32 {
        // Absolute gate at -70 LUFS, then relative gate 10 LU below the ungated mean.
        let abs_gate = 10f64.powf((-70.0 + 0.691) / 10.0);
        let above: Vec<f64> = self.gated.iter().copied().filter(|&e| e > abs_gate).collect();
        if above.is_empty() {
            return -99.0;
        }
        let mean = above.iter().sum::<f64>() / above.len() as f64;
        let rel_gate = mean * 10f64.powf(-10.0 / 10.0);
        let kept: Vec<f64> = above.into_iter().filter(|&e| e > rel_gate).collect();
        if kept.is_empty() {
            return -99.0;
        }
        Self::lufs(kept.iter().sum::<f64>() / kept.len() as f64)
    }
}

fn db(v: f32) -> f32 {
    if v <= 1e-9 { -120.0 } else { 20.0 * v.log10() }
}

pub fn spawn(shared: Arc<Shared>, subs: Subscribers) {
    std::thread::Builder::new()
        .name("analysis".into())
        .spawn(move || run(shared, subs))
        .expect("spawn analysis thread");
}

fn run(shared: Arc<Shared>, subs: Subscribers) {
    let mut tap: Option<Consumer<f32>> = None;
    let fft: Arc<dyn Fft<f32>> = FftPlanner::new().plan_fft_forward(FFT_N);
    let window: Vec<f32> = (0..FFT_N)
        .map(|i| 0.5 - 0.5 * (2.0 * std::f32::consts::PI * i as f32 / FFT_N as f32).cos())
        .collect();
    let window_gain: f32 = window.iter().sum::<f32>() / 2.0;
    let mut hist_l = vec![0f32; FFT_N];
    let mut hist_r = vec![0f32; FFT_N];
    let mut hist_pos = 0usize;
    let mut spec_buf = vec![Complex::new(0f32, 0f32); FFT_N];
    let mut scratch = vec![Complex::new(0f32, 0f32); fft.get_inplace_scratch_len()];
    let mut rate = shared.device_rate.load(Ordering::Relaxed);
    let mut loud = Loudness::new(rate);
    let mut rms_acc = [0f64; 2];
    let mut rms_win: VecDeque<(f64, f64, usize)> = VecDeque::new();
    let mut last_qid: Option<u64> = None;
    let frame_period = Duration::from_micros(16_667);
    let mut next_tick = Instant::now();

    loop {
        next_tick += frame_period;
        if let Some(new_tap) = shared.tap_rx.lock().take() {
            tap = Some(new_tap);
        }
        let r = shared.device_rate.load(Ordering::Relaxed);
        if r != rate {
            rate = r;
            loud = Loudness::new(rate);
        }

        // Drain everything the device thread tapped since the last frame.
        let mut peak = [0f32; 2];
        let mut got = 0usize;
        let mut sq = [0f64; 2];
        if let Some(t) = tap.as_mut() {
            let n = t.slots() & !1;
            if let Ok(chunk) = t.read_chunk(n) {
                let (a, b) = chunk.as_slices();
                for pair in a.chunks_exact(2).chain(b.chunks_exact(2)) {
                    let (l, r) = (pair[0], pair[1]);
                    hist_l[hist_pos] = l;
                    hist_r[hist_pos] = r;
                    hist_pos = (hist_pos + 1) % FFT_N;
                    peak[0] = peak[0].max(l.abs());
                    peak[1] = peak[1].max(r.abs());
                    sq[0] += (l * l) as f64;
                    sq[1] += (r * r) as f64;
                    loud.push(l, r);
                    got += 1;
                }
                chunk.commit_all();
            }
        }
        if got == 0 {
            // Nothing playing: let the displays decay naturally toward silence.
            let n = (rate as usize / 60).min(FFT_N);
            for _ in 0..n {
                hist_l[hist_pos] *= 0.0;
                hist_r[hist_pos] *= 0.0;
                hist_pos = (hist_pos + 1) % FFT_N;
            }
        }

        // RMS over ~300 ms
        rms_win.push_back((sq[0], sq[1], got));
        rms_acc[0] += sq[0];
        rms_acc[1] += sq[1];
        while rms_win.len() > 18 {
            let (a, b, _) = rms_win.pop_front().unwrap();
            rms_acc[0] -= a;
            rms_acc[1] -= b;
        }
        let rms_n: usize = rms_win.iter().map(|w| w.2).sum::<usize>().max(1);
        let rms = [
            db(((rms_acc[0].max(0.0) / rms_n as f64).sqrt()) as f32),
            db(((rms_acc[1].max(0.0) / rms_n as f64).sqrt()) as f32),
        ];

        // FFT on the mono sum, oldest-to-newest order.
        for i in 0..FFT_N {
            let idx = (hist_pos + i) % FFT_N;
            spec_buf[i] = Complex::new((hist_l[idx] + hist_r[idx]) * 0.5 * window[i], 0.0);
        }
        fft.process_with_scratch(&mut spec_buf, &mut scratch);
        let bin_hz = rate as f32 / FFT_N as f32;
        let (fmin, fmax) = (20f32, 20000f32.min(rate as f32 * 0.5));
        let mut spectrum = Vec::with_capacity(BANDS);
        for b in 0..BANDS {
            let f0 = fmin * (fmax / fmin).powf(b as f32 / BANDS as f32);
            let f1 = fmin * (fmax / fmin).powf((b + 1) as f32 / BANDS as f32);
            let i0 = ((f0 / bin_hz) as usize).max(1);
            let i1 = ((f1 / bin_hz).ceil() as usize).max(i0 + 1).min(FFT_N / 2);
            let mut m = 0f32;
            for c in &spec_buf[i0..i1] {
                m = m.max(c.norm());
            }
            spectrum.push(db(m / window_gain));
        }

        // Vectorscope: last 512 frames, every other one, rotated to M/S axes.
        let mut scope = Vec::with_capacity(SCOPE_POINTS * 2);
        let (mut slr, mut sll, mut srr) = (0f32, 0f32, 0f32);
        for i in 0..SCOPE_POINTS {
            let idx = (hist_pos + FFT_N - (SCOPE_POINTS - i) * 2) % FFT_N;
            let (l, r) = (hist_l[idx], hist_r[idx]);
            scope.push((l - r) * std::f32::consts::FRAC_1_SQRT_2);
            scope.push((l + r) * std::f32::consts::FRAC_1_SQRT_2);
            slr += l * r;
            sll += l * l;
            srr += r * r;
        }
        let correlation = if sll * srr > 1e-12 { slr / (sll * srr).sqrt() } else { 0.0 };

        // Position from the segment map.
        let (qid, position, duration) = match shared.locate() {
            Some((seg, pos)) => (Some(seg.qid), pos, seg.duration),
            None => (None, 0.0, 0.0),
        };
        if qid != last_qid {
            loud.reset_integrated();
            last_qid = qid;
        }

        let frame = AnalysisFrame {
            qid,
            position,
            duration,
            spectrum,
            scope,
            correlation,
            peak: [db(peak[0]), db(peak[1])],
            rms,
            lufs_m: loud.momentary(),
            lufs_s: loud.short_term(),
            lufs_i: loud.integrated(),
            sample_rate: loud.fs,
            underruns: shared.underruns.load(Ordering::Relaxed),
        };
        {
            let mut s = subs.lock();
            s.retain(|ch| ch.send(frame.clone()).is_ok());
        }

        let now = Instant::now();
        if next_tick > now {
            std::thread::sleep(next_tick - now);
        } else {
            next_tick = now;
        }
    }
}

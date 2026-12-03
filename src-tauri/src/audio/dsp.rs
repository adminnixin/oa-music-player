//! Reorderable DSP chain: parametric EQ (RBJ biquads, f64 state), crossfeed, stereo width,
//! and a peak limiter. When every stage is neutral the chain reports itself transparent and
//! the engine skips it entirely, which keeps the bit-perfect path untouched.

use serde::{Deserialize, Serialize};
use std::f64::consts::PI;

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum FilterKind {
    Peak,
    LowShelf,
    HighShelf,
    LowPass,
    HighPass,
    Notch,
    BandPass,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EqBand {
    pub kind: FilterKind,
    pub freq: f64,
    pub gain: f64,
    pub q: f64,
    pub enabled: bool,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum StageKind {
    Eq,
    Crossfeed,
    Width,
    Limiter,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DspSettings {
    pub order: Vec<StageKind>,
    pub eq_enabled: bool,
    pub preamp_db: f64,
    pub bands: Vec<EqBand>,
    pub crossfeed_enabled: bool,
    /// Amount of opposite channel fed across, in dB (e.g. -6).
    pub crossfeed_level_db: f64,
    pub crossfeed_cutoff: f64,
    pub width_enabled: bool,
    /// 0 = mono, 1 = unchanged, 2 = extra wide.
    pub width: f64,
    pub limiter_enabled: bool,
    pub limiter_threshold_db: f64,
    pub limiter_release_ms: f64,
}

/// Only fields changed by a panel are applied to the engine's latest settings.
#[derive(Deserialize, Default, Clone, Debug)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct DspPatch {
    pub order: Option<Vec<StageKind>>,
    pub eq_enabled: Option<bool>,
    pub preamp_db: Option<f64>,
    pub bands: Option<Vec<EqBand>>,
    pub crossfeed_enabled: Option<bool>,
    pub crossfeed_level_db: Option<f64>,
    pub crossfeed_cutoff: Option<f64>,
    pub width_enabled: Option<bool>,
    pub width: Option<f64>,
    pub limiter_enabled: Option<bool>,
    pub limiter_threshold_db: Option<f64>,
    pub limiter_release_ms: Option<f64>,
}

impl DspPatch {
    pub fn apply(self, s: &mut DspSettings) {
        macro_rules! apply { ($($field:ident),*) => { $(if let Some(v) = self.$field { s.$field = v; })* }; }
        apply!(order, eq_enabled, preamp_db, bands, crossfeed_enabled, crossfeed_level_db,
            crossfeed_cutoff, width_enabled, width, limiter_enabled, limiter_threshold_db, limiter_release_ms);
    }
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct DspAck {
    pub dsp: DspSettings,
    pub dsp_revision: u64,
}

impl Default for DspSettings {
    fn default() -> Self {
        let freqs = [31.0, 62.0, 125.0, 250.0, 500.0, 1000.0, 2000.0, 4000.0, 8000.0, 16000.0];
        let bands = freqs
            .iter()
            .enumerate()
            .map(|(i, &f)| EqBand {
                kind: match i {
                    0 => FilterKind::LowShelf,
                    9 => FilterKind::HighShelf,
                    _ => FilterKind::Peak,
                },
                freq: f,
                gain: 0.0,
                q: if i == 0 || i == 9 { 0.707 } else { 1.41 },
                enabled: true,
            })
            .collect();
        Self {
            order: vec![StageKind::Eq, StageKind::Crossfeed, StageKind::Width, StageKind::Limiter],
            eq_enabled: false,
            preamp_db: 0.0,
            bands,
            crossfeed_enabled: false,
            crossfeed_level_db: -6.0,
            crossfeed_cutoff: 700.0,
            width_enabled: false,
            width: 1.0,
            limiter_enabled: false,
            limiter_threshold_db: -0.3,
            limiter_release_ms: 80.0,
        }
    }
}

impl DspSettings {
    fn eq_active(&self) -> bool {
        self.eq_enabled
            && (self.preamp_db.abs() > 1e-9
                || self.bands.iter().any(|b| {
                    b.enabled
                        && !(matches!(b.kind, FilterKind::Peak | FilterKind::LowShelf | FilterKind::HighShelf)
                            && b.gain.abs() < 1e-9)
                }))
    }

    /// True when the chain would not alter a single sample.
    pub fn is_transparent(&self) -> bool {
        !self.eq_active()
            && !self.crossfeed_enabled
            && !(self.width_enabled && (self.width - 1.0).abs() > 1e-9)
            && !self.limiter_enabled
    }
}

#[derive(Clone, Copy, Default)]
struct Coeffs {
    b0: f64,
    b1: f64,
    b2: f64,
    a1: f64,
    a2: f64,
}

/// RBJ Audio-EQ-Cookbook coefficients.
fn design(kind: FilterKind, freq: f64, gain_db: f64, q: f64, fs: f64) -> Coeffs {
    let f = freq.clamp(10.0, fs * 0.49);
    let w0 = 2.0 * PI * f / fs;
    let (sn, cs) = w0.sin_cos();
    let q = q.max(0.05);
    let alpha = sn / (2.0 * q);
    let a = 10f64.powf(gain_db / 40.0);
    let (b0, b1, b2, a0, a1, a2) = match kind {
        FilterKind::Peak => (1.0 + alpha * a, -2.0 * cs, 1.0 - alpha * a, 1.0 + alpha / a, -2.0 * cs, 1.0 - alpha / a),
        FilterKind::LowPass => ((1.0 - cs) / 2.0, 1.0 - cs, (1.0 - cs) / 2.0, 1.0 + alpha, -2.0 * cs, 1.0 - alpha),
        FilterKind::HighPass => ((1.0 + cs) / 2.0, -(1.0 + cs), (1.0 + cs) / 2.0, 1.0 + alpha, -2.0 * cs, 1.0 - alpha),
        FilterKind::Notch => (1.0, -2.0 * cs, 1.0, 1.0 + alpha, -2.0 * cs, 1.0 - alpha),
        FilterKind::BandPass => (alpha, 0.0, -alpha, 1.0 + alpha, -2.0 * cs, 1.0 - alpha),
        FilterKind::LowShelf => {
            let s = 2.0 * a.sqrt() * alpha;
            (
                a * ((a + 1.0) - (a - 1.0) * cs + s),
                2.0 * a * ((a - 1.0) - (a + 1.0) * cs),
                a * ((a + 1.0) - (a - 1.0) * cs - s),
                (a + 1.0) + (a - 1.0) * cs + s,
                -2.0 * ((a - 1.0) + (a + 1.0) * cs),
                (a + 1.0) + (a - 1.0) * cs - s,
            )
        }
        FilterKind::HighShelf => {
            let s = 2.0 * a.sqrt() * alpha;
            (
                a * ((a + 1.0) + (a - 1.0) * cs + s),
                -2.0 * a * ((a - 1.0) + (a + 1.0) * cs),
                a * ((a + 1.0) + (a - 1.0) * cs - s),
                (a + 1.0) - (a - 1.0) * cs + s,
                2.0 * ((a - 1.0) - (a + 1.0) * cs),
                (a + 1.0) - (a - 1.0) * cs - s,
            )
        }
    };
    Coeffs { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 }
}

/// Transposed direct form II biquad, stereo, f64 state.
#[derive(Clone, Default)]
struct Biquad {
    c: Coeffs,
    z: [[f64; 2]; 2],
}

impl Biquad {
    #[inline]
    fn tick(&mut self, ch: usize, x: f64) -> f64 {
        let z = &mut self.z[ch];
        let y = self.c.b0 * x + z[0];
        z[0] = self.c.b1 * x - self.c.a1 * y + z[1];
        z[1] = self.c.b2 * x - self.c.a2 * y;
        y
    }
}

pub struct DspChain {
    settings: DspSettings,
    fs: f64,
    eq: Vec<Biquad>,
    preamp: f64,
    xf_lp: [f64; 2],
    xf_coef: f64,
    xf_gain: f64,
    lim_gain: f64,
    lim_release: f64,
    lim_thresh: f64,
}

impl DspChain {
    pub fn new(settings: DspSettings, fs: u32) -> Self {
        let mut c = Self {
            settings: settings.clone(),
            fs: fs as f64,
            eq: Vec::new(),
            preamp: 1.0,
            xf_lp: [0.0; 2],
            xf_coef: 0.0,
            xf_gain: 0.0,
            lim_gain: 1.0,
            lim_release: 0.0,
            lim_thresh: 1.0,
        };
        c.configure(settings, fs);
        c
    }

    pub fn settings(&self) -> &DspSettings {
        &self.settings
    }

    pub fn is_transparent(&self) -> bool {
        self.settings.is_transparent()
    }

    /// Recompute coefficients, preserving filter state where the band layout is unchanged.
    pub fn configure(&mut self, s: DspSettings, fs: u32) {
        let fsf = fs as f64;
        let same_layout = self.eq.len() == s.bands.len() && (self.fs - fsf).abs() < 1.0;
        if !same_layout {
            self.eq = vec![Biquad::default(); s.bands.len()];
        }
        for (bq, b) in self.eq.iter_mut().zip(&s.bands) {
            bq.c = design(b.kind, b.freq, b.gain, b.q, fsf);
        }
        self.preamp = 10f64.powf(s.preamp_db / 20.0);
        self.xf_coef = (-2.0 * PI * s.crossfeed_cutoff / fsf).exp();
        self.xf_gain = 10f64.powf(s.crossfeed_level_db / 20.0);
        self.lim_thresh = 10f64.powf(s.limiter_threshold_db / 20.0);
        self.lim_release = (-1.0 / (s.limiter_release_ms.max(1.0) * 0.001 * fsf)).exp();
        self.fs = fsf;
        self.settings = s;
    }

    pub fn reset(&mut self) {
        for b in &mut self.eq {
            b.z = [[0.0; 2]; 2];
        }
        self.xf_lp = [0.0; 2];
        self.lim_gain = 1.0;
    }

    pub fn process(&mut self, buf: &mut [f32]) {
        if self.is_transparent() {
            return;
        }
        let eq_on = self.settings.eq_active();
        for frame in buf.chunks_exact_mut(2) {
            let mut l = frame[0] as f64;
            let mut r = frame[1] as f64;
            for stage in &self.settings.order {
                match stage {
                    StageKind::Eq if eq_on => {
                        l *= self.preamp;
                        r *= self.preamp;
                        for (bq, band) in self.eq.iter_mut().zip(&self.settings.bands) {
                            if band.enabled {
                                l = bq.tick(0, l);
                                r = bq.tick(1, r);
                            }
                        }
                    }
                    StageKind::Crossfeed if self.settings.crossfeed_enabled => {
                        // One-pole low-passed opposite channel, level-normalised.
                        let a = self.xf_coef;
                        self.xf_lp[0] = (1.0 - a) * l + a * self.xf_lp[0];
                        self.xf_lp[1] = (1.0 - a) * r + a * self.xf_lp[1];
                        let g = self.xf_gain;
                        let n = 1.0 / (1.0 + g);
                        let (nl, nr) = ((l + g * self.xf_lp[1]) * n, (r + g * self.xf_lp[0]) * n);
                        l = nl;
                        r = nr;
                    }
                    StageKind::Width if self.settings.width_enabled => {
                        let m = (l + r) * 0.5;
                        let s = (l - r) * 0.5 * self.settings.width;
                        l = m + s;
                        r = m - s;
                    }
                    StageKind::Limiter if self.settings.limiter_enabled => {
                        let peak = l.abs().max(r.abs());
                        let target = if peak > self.lim_thresh { self.lim_thresh / peak } else { 1.0 };
                        // Instant attack, exponential release.
                        self.lim_gain = if target < self.lim_gain {
                            target
                        } else {
                            target + (self.lim_gain - target) * self.lim_release
                        };
                        l *= self.lim_gain;
                        r *= self.lim_gain;
                    }
                    _ => {}
                }
            }
            frame[0] = l as f32;
            frame[1] = r as f32;
        }
    }
}

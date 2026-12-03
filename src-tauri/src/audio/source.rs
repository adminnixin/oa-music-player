//! Decoders producing interleaved stereo f32 at the file's native sample rate.
//! A source may be bounded (`start`/`end`) so CUE-sheet tracks inside one big file
//! behave exactly like standalone files, sample-accurately.

use anyhow::{anyhow, bail, Result};
use std::fs::File;
use std::path::{Path, PathBuf};
use symphonia::core::audio::{Channels, SampleBuffer};
use symphonia::core::codecs::{CodecParameters, Decoder, DecoderOptions, CODEC_TYPE_NULL};
use symphonia::core::errors::Error as SymErr;
use symphonia::core::formats::{FormatOptions, FormatReader, Packet, SeekMode, SeekTo};
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;
use symphonia::core::units::{Time, TimeBase};

use super::dsd::DsfSource;

pub trait Source: Send {
    fn sample_rate(&self) -> u32;
    /// Duration in seconds relative to the logical track start.
    fn duration(&self) -> Option<f64>;
    /// Append up to `max_frames` stereo frames to `out`. Returns frames appended; 0 = end.
    fn read(&mut self, out: &mut Vec<f32>, max_frames: usize) -> usize;
    /// Seek, in seconds relative to the logical track start.
    fn seek(&mut self, secs: f64) -> Result<()>;
}

pub fn open(path: &Path, start: f64, end: Option<f64>) -> Result<Box<dyn Source>> {
    validate_bounds(start, end)?;
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if ext == "dsf" {
        return Ok(Box::new(DsfSource::open(path, start, end)?));
    }
    Ok(Box::new(SymphoniaSource::open(path, start, end)?))
}

pub fn validate_bounds(start: f64, end: Option<f64>) -> Result<()> {
    if !start.is_finite() || start < 0.0 || end.is_some_and(|e| !e.is_finite() || e <= start) {
        bail!("invalid_track_range");
    }
    Ok(())
}

/// The decoder's channel mask defines interleaved order. Every labelled channel
/// contributes; both output channels share one normalization to retain balance.
pub struct StereoMix(Vec<(f32, f32)>);

impl StereoMix {
    pub fn new(layout: Channels) -> Self {
        if layout.count() == 1 { return Self(vec![(1.0, 1.0)]); }
        let left = Channels::REAR_LEFT | Channels::SIDE_LEFT | Channels::FRONT_LEFT_CENTRE
            | Channels::TOP_FRONT_LEFT | Channels::TOP_REAR_LEFT | Channels::REAR_LEFT_CENTRE
            | Channels::FRONT_LEFT_WIDE | Channels::FRONT_LEFT_HIGH;
        let right = Channels::REAR_RIGHT | Channels::SIDE_RIGHT | Channels::FRONT_RIGHT_CENTRE
            | Channels::TOP_FRONT_RIGHT | Channels::TOP_REAR_RIGHT | Channels::REAR_RIGHT_CENTRE
            | Channels::FRONT_RIGHT_WIDE | Channels::FRONT_RIGHT_HIGH;
        let k = std::f32::consts::FRAC_1_SQRT_2;
        let mut weights: Vec<_> = layout.iter().map(|ch| {
            if ch == Channels::FRONT_LEFT { (1.0, 0.0) }
            else if ch == Channels::FRONT_RIGHT { (0.0, 1.0) }
            else if left.intersects(ch) { (k, 0.0) }
            else if right.intersects(ch) { (0.0, k) }
            else if (Channels::LFE1 | Channels::LFE2).intersects(ch) { (0.5, 0.5) }
            else { (k, k) }
        }).collect();
        let norm = weights.iter().map(|w| w.0).sum::<f32>()
            .max(weights.iter().map(|w| w.1).sum::<f32>()).max(1.0);
        for w in &mut weights { w.0 /= norm; w.1 /= norm; }
        Self(weights)
    }

    pub fn fold(&self, frame: &[f32]) -> (f32, f32) {
        frame.iter().zip(&self.0).fold((0.0, 0.0), |(l, r), (v, w)| (l + v * w.0, r + v * w.1))
    }
}

/// Opens the container and picks the first audio track. The extension is only a hint:
/// content sniffing wins, so e.g. an MP4/AAC file named ".mp3" still opens.
fn probe(path: &Path) -> Result<(Box<dyn FormatReader>, u32, CodecParameters)> {
    let file = File::open(path)?;
    let mss = MediaSourceStream::new(Box::new(file), Default::default());
    let mut hint = Hint::new();
    if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
        hint.with_extension(ext);
    }
    // enable_gapless trims encoder delay/padding (LAME/iTunes headers) for MP3/AAC.
    let fmt_opts = FormatOptions { enable_gapless: true, ..Default::default() };
    let probed = symphonia::default::get_probe().format(&hint, mss, &fmt_opts, &MetadataOptions::default())?;
    let format = probed.format;
    let track = format
        .tracks()
        .iter()
        .find(|t| t.codec_params.codec != CODEC_TYPE_NULL)
        .ok_or_else(|| anyhow!("no audio track"))?;
    let (id, params) = (track.id, track.codec_params.clone());
    Ok((format, id, params))
}

/// Exact duration by walking the container's packets (demux only, no decoding). Needed for
/// streams whose header carries no length: fragmented MP4 (web downloads), raw ADTS AAC,
/// MP3 without a Xing/VBRI header. Takes a few ms for a typical song.
pub fn scan_duration(path: &Path) -> Option<f64> {
    let (mut format, id, params) = probe(path).ok()?;
    let rate = params.sample_rate?;
    let mut end_ts = 0u64;
    while let Ok(p) = format.next_packet() {
        if p.track_id() == id {
            end_ts = end_ts.max(p.ts() + p.dur());
        }
    }
    let secs = match params.time_base {
        Some(tb) => {
            let t = tb.calc_time(end_ts);
            t.seconds as f64 + t.frac
        }
        None => end_ts as f64 / rate as f64,
    };
    (secs > 0.0).then_some(secs)
}

pub struct SymphoniaSource {
    path: PathBuf,
    /// Packet already read (while seeking by scanning) that must be decoded next.
    carry: Option<Packet>,
    format: Box<dyn FormatReader>,
    decoder: Box<dyn Decoder>,
    track_id: u32,
    rate: u32,
    time_base: Option<TimeBase>,
    start_frame: u64,
    end_frame: Option<u64>,
    total_frames: Option<u64>,
    /// Absolute frame index of the next frame in `pending[pending_pos..]`.
    cursor: u64,
    /// Frames before this absolute index are discarded (sample-accurate seeking).
    discard_until: u64,
    pending: Vec<f32>,
    pending_pos: usize,
    sample_buf: Option<SampleBuffer<f32>>,
    eof: bool,
}

impl SymphoniaSource {
    pub fn open(path: &Path, start: f64, end: Option<f64>) -> Result<Self> {
        validate_bounds(start, end)?;
        let (format, track_id, params) = probe(path)?;
        let rate = params.sample_rate.ok_or_else(|| anyhow!("unknown sample rate"))?;
        let decoder = symphonia::default::get_codecs().make(&params, &DecoderOptions::default())?;
        let start_frame = (start.max(0.0) * rate as f64).round() as u64;
        let end_frame = end.map(|e| (e * rate as f64).round() as u64);
        if rate == 0 || end_frame.is_some_and(|e| e <= start_frame)
            || params.n_frames.is_some_and(|n| start_frame >= n)
        { bail!("invalid_track_range"); }
        let mut s = Self {
            path: path.to_path_buf(),
            carry: None,
            format,
            decoder,
            track_id,
            rate,
            time_base: params.time_base,
            start_frame,
            end_frame,
            total_frames: params.n_frames,
            cursor: 0,
            discard_until: 0,
            pending: Vec::with_capacity(16384),
            pending_pos: 0,
            sample_buf: None,
            eof: false,
        };
        if start_frame > 0 {
            s.seek(0.0)?;
        }
        Ok(s)
    }

    fn ts_to_frame(&self, ts: u64) -> u64 {
        match self.time_base {
            Some(tb) => {
                let t = tb.calc_time(ts);
                ((t.seconds as f64 + t.frac) * self.rate as f64).round() as u64
            }
            None => ts,
        }
    }

    fn remake_decoder(&mut self) -> bool {
        let params = self
            .format
            .tracks()
            .iter()
            .find(|t| t.id == self.track_id)
            .map(|t| t.codec_params.clone());
        match params.and_then(|p| symphonia::default::get_codecs().make(&p, &DecoderOptions::default()).ok()) {
            Some(d) => {
                self.decoder = d;
                true
            }
            None => false,
        }
    }

    fn seek_by_scanning(&mut self, target: u64) -> Result<()> {
        let (format, track_id, params) = probe(&self.path)?;
        self.format = format;
        self.track_id = track_id;
        self.decoder = symphonia::default::get_codecs().make(&params, &DecoderOptions::default())?;
        self.cursor = 0;
        loop {
            let p = match self.format.next_packet() {
                Ok(p) => p,
                Err(_) => {
                    self.eof = true;
                    return Ok(());
                }
            };
            if p.track_id() != self.track_id {
                continue;
            }
            if self.ts_to_frame(p.ts() + p.dur()) > target {
                self.cursor = self.ts_to_frame(p.ts());
                self.carry = Some(p);
                return Ok(());
            }
        }
    }

    /// Decodes the next packet into `pending`. Returns false at end of stream.
    fn decode_next(&mut self) -> bool {
        loop {
            if self.eof {
                return false;
            }
            let next = match self.carry.take() {
                Some(p) => Ok(p),
                None => self.format.next_packet(),
            };
            let packet = match next {
                Ok(p) => p,
                Err(SymErr::ResetRequired) => {
                    if self.remake_decoder() {
                        continue;
                    }
                    self.eof = true;
                    return false;
                }
                Err(_) => {
                    self.eof = true;
                    return false;
                }
            };
            if packet.track_id() != self.track_id {
                continue;
            }
            let decoded = match self.decoder.decode(&packet) {
                Ok(d) => d,
                // Corrupt packets are skipped rather than ending the track.
                Err(SymErr::DecodeError(_)) | Err(SymErr::IoError(_)) => continue,
                Err(_) => {
                    self.eof = true;
                    return false;
                }
            };
            let frames = decoded.frames();
            if frames == 0 {
                continue;
            }
            let spec = *decoded.spec();
            let ch = spec.channels.count().max(1);
            let cap = decoded.capacity() as u64;
            if self
                .sample_buf
                .as_ref()
                .map_or(true, |b| (b.capacity() as u64) < cap * ch as u64)
            {
                self.sample_buf = Some(SampleBuffer::<f32>::new(cap, spec));
            }
            let buf = self.sample_buf.as_mut().unwrap();
            buf.copy_interleaved_ref(decoded);
            let samples = buf.samples();

            self.pending.clear();
            self.pending_pos = 0;
            let mix = StereoMix::new(spec.channels);
            for f in samples.chunks_exact(ch).take(frames) {
                let (l, r) = mix.fold(f);
                self.pending.push(l);
                self.pending.push(r);
            }
            if self.cursor < self.discard_until {
                let drop = ((self.discard_until - self.cursor) as usize).min(frames);
                self.pending_pos = drop * 2;
                self.cursor += drop as u64;
            }
            if self.pending_pos < self.pending.len() {
                return true;
            }
        }
    }
}

impl Source for SymphoniaSource {
    fn sample_rate(&self) -> u32 {
        self.rate
    }

    fn duration(&self) -> Option<f64> {
        let end = self.end_frame.or(self.total_frames)?;
        Some(end.saturating_sub(self.start_frame) as f64 / self.rate as f64)
    }

    fn read(&mut self, out: &mut Vec<f32>, max_frames: usize) -> usize {
        let mut produced = 0;
        while produced < max_frames {
            if let Some(end) = self.end_frame {
                if self.cursor >= end {
                    self.eof = true;
                    break;
                }
            }
            if self.pending_pos >= self.pending.len() {
                if !self.decode_next() {
                    break;
                }
                continue;
            }
            let avail = (self.pending.len() - self.pending_pos) / 2;
            let mut n = avail.min(max_frames - produced);
            if let Some(end) = self.end_frame {
                n = n.min((end - self.cursor) as usize);
            }
            out.extend_from_slice(&self.pending[self.pending_pos..self.pending_pos + n * 2]);
            self.pending_pos += n * 2;
            self.cursor += n as u64;
            produced += n;
        }
        produced
    }

    fn seek(&mut self, secs: f64) -> Result<()> {
        let target = self.start_frame + (secs.max(0.0) * self.rate as f64).round() as u64;
        let t = target as f64 / self.rate as f64;
        let time = Time::new(t.trunc() as u64, t.fract());
        self.carry = None;
        match self.format.seek(SeekMode::Accurate, SeekTo::Time { time, track_id: Some(self.track_id) }) {
            Ok(seeked) => {
                self.decoder.reset();
                self.cursor = self.ts_to_frame(seeked.actual_ts);
            }
            // Some containers (e.g. fragmented MP4) can't seek: reopen and skip whole packets.
            Err(_) => self.seek_by_scanning(target)?,
        }
        self.discard_until = target.max(self.cursor);
        self.pending.clear();
        self.pending_pos = 0;
        self.eof = false;
        Ok(())
    }
}

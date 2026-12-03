//! DSF (Sony DSD Stream File) reader with DSD -> PCM conversion.
//!
//! 1-bit DSD is low-pass filtered and decimated to 176.4 kHz (or 192 kHz for the 48k family)
//! using a long windowed-sinc FIR evaluated with per-byte lookup tables: every input byte
//! (8 DSD bits) contributes one table lookup instead of 8 multiply-adds.

use anyhow::{bail, Result};
use std::f64::consts::PI;
use std::fs::File;
use std::io::{BufReader, Read, Seek, SeekFrom};
use std::path::Path;
use symphonia::core::audio::Channels;

use super::source::{validate_bounds, Source, StereoMix};

const BLOCK: usize = 4096;

pub struct DsfInfo {
    pub channels: usize,
    pub layout: Channels,
    pub dsd_rate: u32,
    pub sample_count: u64,
    pub lsb_first: bool,
    pub data_start: u64,
    pub metadata_offset: u64,
}

impl DsfInfo {
    pub fn pcm_rate(&self) -> u32 {
        if self.dsd_rate % 44100 == 0 { 176_400 } else { 192_000 }
    }
    pub fn duration(&self) -> f64 {
        self.sample_count as f64 / self.dsd_rate as f64
    }
}

fn u32le(b: &[u8]) -> u32 {
    u32::from_le_bytes([b[0], b[1], b[2], b[3]])
}
fn u64le(b: &[u8]) -> u64 {
    u64::from_le_bytes(b[..8].try_into().unwrap())
}

pub fn read_header<R: Read + Seek>(r: &mut R) -> Result<DsfInfo> {
    let file_len = r.seek(SeekFrom::End(0))?;
    r.seek(SeekFrom::Start(0))?;
    let mut dsd = [0u8; 28];
    r.read_exact(&mut dsd)?;
    if &dsd[0..4] != b"DSD " {
        bail!("not a DSF file");
    }
    let metadata_offset = u64le(&dsd[20..28]);
    if u64le(&dsd[4..12]) != 28 || u64le(&dsd[12..20]) != file_len {
        bail!("DSF: invalid file length");
    }
    let mut fmt = [0u8; 52];
    r.read_exact(&mut fmt)?;
    if &fmt[0..4] != b"fmt " {
        bail!("DSF: missing fmt chunk");
    }
    let fmt_size = u64le(&fmt[4..12]);
    let format_id = u32le(&fmt[16..20]);
    let channel_type = u32le(&fmt[20..24]);
    let channels = u32le(&fmt[24..28]) as usize;
    let dsd_rate = u32le(&fmt[28..32]);
    let bits = u32le(&fmt[32..36]);
    let sample_count = u64le(&fmt[36..44]);
    let block = u32le(&fmt[44..48]) as usize;
    let stereo = Channels::FRONT_LEFT | Channels::FRONT_RIGHT;
    let rear = Channels::REAR_LEFT | Channels::REAR_RIGHT;
    let layout = match channel_type {
        1 => Channels::FRONT_LEFT,
        2 => stereo,
        3 => stereo | Channels::FRONT_CENTRE,
        4 => stereo | rear,
        5 => stereo | Channels::FRONT_CENTRE | Channels::LFE1,
        6 => stereo | Channels::FRONT_CENTRE | rear,
        7 => stereo | Channels::FRONT_CENTRE | Channels::LFE1 | rear,
        _ => bail!("DSF: invalid channel layout"),
    };
    if format_id != 0 || u32le(&fmt[12..16]) != 1 || block != BLOCK
        || !(1..=6).contains(&channels) || layout.count() != channels || !matches!(bits, 1 | 8)
        || fmt_size < 52 || fmt_size > file_len.saturating_sub(40)
    {
        bail!("DSF: unsupported format");
    }
    let out_rate = if dsd_rate % 44100 == 0 { 176_400 } else { 192_000 };
    if dsd_rate % out_rate != 0 || !matches!(dsd_rate / out_rate, 16 | 32 | 64 | 128 | 256) {
        bail!("DSF: unsupported DSD rate {dsd_rate}");
    }
    r.seek(SeekFrom::Start(28 + fmt_size))?;
    let mut data = [0u8; 12];
    r.read_exact(&mut data)?;
    if &data[0..4] != b"data" {
        bail!("DSF: missing data chunk");
    }
    let data_start = r.stream_position()?;
    let data_size = u64le(&data[4..12]);
    let required = sample_count.div_ceil((BLOCK * 8) as u64)
        .checked_mul((BLOCK * channels) as u64).ok_or_else(|| anyhow::anyhow!("DSF: data size overflow"))?;
    if data_size < 12 || data_size - 12 < required || data_size - 12 > file_len.saturating_sub(data_start)
        || (metadata_offset != 0 && (metadata_offset < data_start + data_size - 12 || metadata_offset >= file_len))
    { bail!("DSF: truncated or invalid data chunk"); }
    Ok(DsfInfo { channels, layout, dsd_rate, sample_count, lsb_first: bits == 1, data_start, metadata_offset })
}

pub struct DsfSource {
    file: BufReader<File>,
    info: DsfInfo,
    decim: usize,
    out_rate: u32,
    /// K lookup tables, one per byte position in the FIR window.
    tables: Vec<[f32; 256]>,
    /// Per-channel history, stored twice so `hist[pos..pos+K]` is always contiguous.
    hist: Vec<Vec<u8>>,
    hist_pos: usize,
    group: Vec<u8>,
    pending: Vec<f32>,
    pending_pos: usize,
    total_out: u64,
    start_frame: u64,
    end_frame: u64,
    cursor: u64,
    discard_until: u64,
    eof: bool,
}

impl DsfSource {
    pub fn open(path: &Path, start: f64, end: Option<f64>) -> Result<Self> {
        validate_bounds(start, end)?;
        let mut file = BufReader::with_capacity(1 << 16, File::open(path)?);
        let info = read_header(&mut file)?;
        let out_rate = info.pcm_rate();
        let decim = (info.dsd_rate / out_rate) as usize;
        if decim < 8 || decim % 8 != 0 {
            bail!("DSF: unsupported DSD rate {}", info.dsd_rate);
        }
        let k = 3 * decim; // bytes in the FIR window: 384 taps for DSD64
        let tables = design_tables(k, info.dsd_rate as f64, out_rate as f64);
        let total_out = info.sample_count / decim as u64;
        let start_frame = (start.max(0.0) * out_rate as f64) as u64;
        let end_frame = end
            .map(|e| ((e * out_rate as f64) as u64).min(total_out))
            .unwrap_or(total_out);
        let channels = info.channels;
        if end_frame <= start_frame { bail!("invalid_track_range"); }
        let mut s = Self {
            file,
            info,
            decim,
            out_rate,
            tables,
            hist: vec![vec![0x69u8; 2 * k]; channels],
            hist_pos: 0,
            group: vec![0u8; BLOCK * channels],
            pending: Vec::new(),
            pending_pos: 0,
            total_out,
            start_frame,
            end_frame,
            cursor: 0,
            discard_until: 0,
            eof: false,
        };
        s.seek(0.0)?;
        Ok(s)
    }

    fn decode_group(&mut self) -> bool {
        let ch = self.info.channels;
        let n = BLOCK * ch;
        let mut filled = 0;
        while filled < n {
            match self.file.read(&mut self.group[filled..n]) {
                Ok(0) => break,
                Ok(m) => filled += m,
                Err(_) => break,
            }
        }
        if filled < n {
            self.eof = true;
            if filled == 0 {
                return false;
            }
            self.group[filled..n].fill(0x69); // DSD idle pattern
        }
        let bpo = self.decim / 8; // bytes per output sample
        let outs = BLOCK / bpo;
        let k = self.tables.len();
        let used = ch;
        let mut outv: Vec<Vec<f32>> = (0..used).map(|_| Vec::with_capacity(outs)).collect();
        let mut end_pos = self.hist_pos;
        for c in 0..used {
            let data = &self.group[c * BLOCK..(c + 1) * BLOCK];
            let hist = &mut self.hist[c];
            let mut pos = self.hist_pos;
            for o in 0..outs {
                for j in 0..bpo {
                    let mut b = data[o * bpo + j];
                    if !self.info.lsb_first {
                        b = b.reverse_bits();
                    }
                    hist[pos] = b;
                    hist[pos + k] = b;
                    pos += 1;
                    if pos == k {
                        pos = 0;
                    }
                }
                // hist[pos..pos+k] is oldest..newest
                let window = &hist[pos..pos + k];
                let mut acc = 0.0f32;
                for (t, &byte) in window.iter().enumerate() {
                    acc += self.tables[t][byte as usize];
                }
                outv[c].push(acc);
            }
            end_pos = pos;
        }
        self.hist_pos = end_pos;
        self.pending.clear();
        self.pending_pos = 0;
        let mix = StereoMix::new(self.info.layout);
        let mut frame = [0.0; 6];
        for i in 0..outs {
            for c in 0..used { frame[c] = outv[c][i]; }
            let (l, r) = mix.fold(&frame[..used]);
            self.pending.push(l);
            self.pending.push(r);
        }
        if self.cursor < self.discard_until {
            let drop = ((self.discard_until - self.cursor) as usize).min(outs);
            self.pending_pos = drop * 2;
            self.cursor += drop as u64;
        }
        true
    }
}

/// Blackman-windowed sinc low-pass, folded into per-byte lookup tables.
fn design_tables(k: usize, dsd_rate: f64, out_rate: f64) -> Vec<[f32; 256]> {
    let n = k * 8;
    let fc = (out_rate * 0.5 * 0.4) / dsd_rate; // ~35 kHz passband edge, normalised
    let m = (n - 1) as f64;
    let mut h: Vec<f64> = (0..n)
        .map(|i| {
            let x = i as f64 - m / 2.0;
            let sinc = if x.abs() < 1e-12 { 2.0 * fc } else { (2.0 * PI * fc * x).sin() / (PI * x) };
            let w = 0.42 - 0.5 * (2.0 * PI * i as f64 / m).cos() + 0.08 * (4.0 * PI * i as f64 / m).cos();
            sinc * w
        })
        .collect();
    let sum: f64 = h.iter().sum();
    h.iter_mut().for_each(|v| *v /= sum);
    (0..k)
        .map(|t| {
            let mut tab = [0f32; 256];
            for (byte, slot) in tab.iter_mut().enumerate() {
                let mut acc = 0.0;
                for b in 0..8 {
                    // LSB is the earliest bit in time
                    let bit = (byte >> b) & 1;
                    acc += h[t * 8 + b] * if bit == 1 { 1.0 } else { -1.0 };
                }
                *slot = acc as f32;
            }
            tab
        })
        .collect()
}

impl Source for DsfSource {
    fn sample_rate(&self) -> u32 {
        self.out_rate
    }

    fn duration(&self) -> Option<f64> {
        Some(self.end_frame.saturating_sub(self.start_frame) as f64 / self.out_rate as f64)
    }

    fn read(&mut self, out: &mut Vec<f32>, max_frames: usize) -> usize {
        let mut produced = 0;
        while produced < max_frames {
            if self.cursor >= self.end_frame {
                break;
            }
            if self.pending_pos >= self.pending.len() {
                if self.eof || !self.decode_group() {
                    break;
                }
                continue;
            }
            let avail = (self.pending.len() - self.pending_pos) / 2;
            let n = avail
                .min(max_frames - produced)
                .min((self.end_frame - self.cursor) as usize);
            out.extend_from_slice(&self.pending[self.pending_pos..self.pending_pos + n * 2]);
            self.pending_pos += n * 2;
            self.cursor += n as u64;
            produced += n;
        }
        produced
    }

    fn seek(&mut self, secs: f64) -> Result<()> {
        let target = (self.start_frame + (secs.max(0.0) * self.out_rate as f64) as u64).min(self.total_out);
        let outs_per_group = (BLOCK * 8 / self.decim) as u64;
        let group_idx = target / outs_per_group;
        let offset = self.info.data_start + group_idx * (BLOCK * self.info.channels) as u64;
        self.file.seek(SeekFrom::Start(offset))?;
        for h in &mut self.hist {
            h.fill(0x69);
        }
        self.hist_pos = 0;
        self.cursor = group_idx * outs_per_group;
        self.discard_until = target;
        self.pending.clear();
        self.pending_pos = 0;
        self.eof = false;
        Ok(())
    }
}

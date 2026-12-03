//! WSOLA (Waveform-Similarity Overlap-Add) time stretching.
//!
//! Changes playback speed without changing pitch. Each output hop takes a Hann-windowed
//! frame from the input near its nominal position, shifted within a tolerance to the offset
//! whose waveform best continues the previous frame (maximum cross-correlation). This avoids
//! the phasiness of plain OLA. Only engaged when speed != 1.0, so normal playback stays
//! bit-exact.

const N: usize = 2048; // frame length
const HS: usize = N / 2; // synthesis hop (50% overlap, Hann sums to 1)
const TOL: usize = 384; // search tolerance in frames
const CORR_STRIDE: usize = 4; // decimated correlation for speed

pub struct Wsola {
    window: Vec<f32>,
    /// Interleaved stereo input, index 0 is frame `base`.
    input: Vec<f32>,
    /// Nominal analysis position, relative to `input[0]` (frames).
    pos: f64,
    /// Where the previous frame naturally continues (chosen + HS), relative to `input[0]`.
    natural: Option<usize>,
    /// Second half of the previous windowed frame, stereo interleaved.
    overlap: Vec<f32>,
    expected: f64,
    emitted: usize,
    speed: f64,
    flushed: bool,
}

impl Default for Wsola {
    fn default() -> Self {
        Self::new()
    }
}

impl Wsola {
    pub fn new() -> Self {
        let window = (0..N)
            .map(|i| 0.5 - 0.5 * (2.0 * std::f32::consts::PI * i as f32 / N as f32).cos())
            .collect();
        Self { window, input: Vec::new(), pos: 0.0, natural: None, overlap: vec![0.0; HS * 2],
            expected: 0.0, emitted: 0, speed: 1.0, flushed: false }
    }

    fn frames(&self) -> usize {
        self.input.len() / 2
    }

    #[inline]
    fn mono(&self, i: usize) -> f32 {
        self.input[i * 2] + self.input[i * 2 + 1]
    }

    fn best_offset(&self, nominal: usize, natural: usize) -> usize {
        let lo = nominal.saturating_sub(TOL);
        let hi = nominal + TOL;
        let mut best = nominal;
        let mut best_score = f32::MIN;
        let mut cand = lo;
        while cand <= hi {
            let mut score = 0.0f32;
            let mut i = 0;
            while i < HS {
                score += self.mono(cand + i) * self.mono(natural + i);
                i += CORR_STRIDE;
            }
            if score > best_score {
                best_score = score;
                best = cand;
            }
            cand += 2;
        }
        best
    }

    /// Feed interleaved stereo input, append time-stretched output.
    pub fn process(&mut self, input: &[f32], speed: f64, out: &mut Vec<f32>) {
        if self.flushed { return; }
        self.input.extend_from_slice(input);
        let speed = speed.clamp(0.25, 4.0);
        self.speed = speed;
        self.expected += (input.len() / 2) as f64 / speed;
        self.drain(false, out);
    }

    fn drain(&mut self, ending: bool, out: &mut Vec<f32>) {
        let target = self.expected.round() as usize;
        loop {
            let remaining = target.saturating_sub(self.emitted);
            if remaining == 0 || (!ending && remaining < HS) { break; }
            let nominal = self.pos.round() as usize;
            let natural = self.natural;
            let needed = (nominal + TOL + N).max(natural.map_or(0, |n| n + N));
            if self.frames() < needed {
                if !ending { break; }
                self.input.resize(needed * 2, 0.0);
            }
            let chosen = match natural {
                None => nominal,
                Some(nat) => self.best_offset(nominal, nat),
            };
            let count = HS.min(remaining);
            for i in 0..count {
                // There is no preceding frame at the start: do not fade away a
                // short clip (or its first impulse) against an all-zero overlap.
                let w0 = if natural.is_none() { 1.0 } else { self.window[i] };
                let w1 = self.window[i + HS];
                let a = (chosen + i) * 2;
                let b = (chosen + i + HS) * 2;
                out.push(self.overlap[i * 2] + self.input[a] * w0);
                out.push(self.overlap[i * 2 + 1] + self.input[a + 1] * w0);
                self.overlap[i * 2] = self.input[b] * w1;
                self.overlap[i * 2 + 1] = self.input[b + 1] * w1;
            }
            self.natural = Some(chosen + HS);
            self.pos += HS as f64 * self.speed;
            self.emitted += count;

            // Drop input no longer reachable by any future search.
            let keep_from = (self.pos as usize).saturating_sub(TOL).min(chosen + HS);
            if keep_from > 4 * N {
                self.input.drain(..keep_from * 2);
                self.pos -= keep_from as f64;
                self.natural = Some(chosen + HS - keep_from);
            }
        }
    }

    /// Process the buffered input with zero padding, trimming only the synthetic
    /// tail to the accumulated target duration. Repeated flushes are harmless.
    pub fn flush(&mut self, out: &mut Vec<f32>) {
        if self.flushed { return; }
        self.drain(true, out);
        self.flushed = true;
        self.overlap.fill(0.0);
        self.input.clear();
    }
}

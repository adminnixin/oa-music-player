//! Streaming wrapper around rubato's windowed-sinc resampler.
//!
//! Handles arbitrary push sizes and flushes the filter tail at end of stream so the resampled track has exactly `in_frames * ratio` frames. That is what
//! makes gapless playback across the resampler seamless. (rubato 0.16 output is already
//! time-aligned with its input; see tests::resampler_length_and_alignment.)

use rubato::{
    Resampler, SincFixedIn, SincInterpolationParameters, SincInterpolationType, WindowFunction,
};

const CHUNK: usize = 1024;

pub struct StreamResampler {
    inner: SincFixedIn<f32>,
    ratio: f64,
    input: [Vec<f32>; 2],
    output: Vec<Vec<f32>>,
    total_in: u64,
    total_out: u64,
}

impl StreamResampler {
    pub fn new(from: u32, to: u32) -> anyhow::Result<Self> {
        let params = SincInterpolationParameters {
            sinc_len: 256,
            f_cutoff: 0.95,
            interpolation: SincInterpolationType::Cubic,
            oversampling_factor: 256,
            window: WindowFunction::BlackmanHarris2,
        };
        let ratio = to as f64 / from as f64;
        let inner = SincFixedIn::<f32>::new(ratio, 1.0, params, CHUNK, 2)?;
        let output = inner.output_buffer_allocate(true);
        Ok(Self {
            inner,
            ratio,
            input: [Vec::with_capacity(CHUNK * 2), Vec::with_capacity(CHUNK * 2)],
            output,
            total_in: 0,
            total_out: 0,
        })
    }

    fn emit(&mut self, n: usize, limit: Option<u64>, out: &mut Vec<f32>) {
        for i in 0..n {
            if limit.is_some_and(|l| self.total_out >= l) {
                return;
            }
            out.push(self.output[0][i]);
            out.push(self.output[1][i]);
            self.total_out += 1;
        }
    }

    /// Push interleaved stereo input, append interleaved resampled output.
    pub fn push(&mut self, interleaved: &[f32], out: &mut Vec<f32>) {
        for f in interleaved.chunks_exact(2) {
            self.input[0].push(f[0]);
            self.input[1].push(f[1]);
        }
        self.total_in += (interleaved.len() / 2) as u64;
        loop {
            let need = self.inner.input_frames_next();
            if self.input[0].len() < need {
                break;
            }
            let res = {
                let chans = [&self.input[0][..need], &self.input[1][..need]];
                self.inner.process_into_buffer(&chans, &mut self.output, None)
            };
            match res {
                Ok((nin, nout)) => {
                    self.input[0].drain(..nin);
                    self.input[1].drain(..nin);
                    self.emit(nout, None, out);
                }
                Err(_) => {
                    self.input[0].clear();
                    self.input[1].clear();
                    break;
                }
            }
        }
    }

    /// End of stream: drain buffered input and the filter tail.
    pub fn flush(&mut self, out: &mut Vec<f32>) {
        let expected = (self.total_in as f64 * self.ratio).round() as u64;
        let mut guard = 0;
        while self.total_out < expected && guard < 64 {
            guard += 1;
            let res = if self.input[0].is_empty() {
                self.inner.process_partial_into_buffer(None::<&[&[f32]]>, &mut self.output, None)
            } else {
                let n = self.input[0].len().min(self.inner.input_frames_next());
                let r = {
                    let chans = [&self.input[0][..n], &self.input[1][..n]];
                    self.inner.process_partial_into_buffer(Some(&chans[..]), &mut self.output, None)
                };
                self.input[0].drain(..n);
                self.input[1].drain(..n);
                r
            };
            match res {
                Ok((_, nout)) => self.emit(nout, Some(expected), out),
                Err(_) => break,
            }
        }
    }
}

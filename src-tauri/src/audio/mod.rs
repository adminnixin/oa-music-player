//! Audio engine: decoding -> time-stretch -> resampling -> DSP -> lock-free ring -> device.
//!
//! Thread layout
//! - **engine thread** (`engine.rs`): owns the queue, decks, DSP chain and the ring-buffer
//!   producer. Handles commands, keeps ~200 ms of audio buffered, does gapless/crossfade.
//! - **device thread** (`output.rs`): cpal (shared) or raw WASAPI (exclusive). Real-time safe:
//!   only pops from the ring, applies volume/pause ramps and taps samples for analysis.
//! - **analysis thread** (`analysis.rs`): FFT, vectorscope, peak/RMS, EBU R128 loudness,
//!   playback position; pushes frames to the UI at 60 fps over Tauri IPC channels.

pub mod analysis;
pub mod dsd;
pub mod dsp;
pub mod engine;
pub mod output;
pub mod queue;
pub mod resample;
pub mod source;
pub mod stretch;

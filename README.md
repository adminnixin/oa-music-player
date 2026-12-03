# OA Music Player

A local desktop music player with two views: **Listen** for everyday playback and
**Studio** for EQ, output settings, and audio meters. A Rust audio engine runs separately
from the React interface. This is a source preview, not an installer release.

```bash
npm ci
npm run tauri dev      # dev build (Rust deps are compiled with opt-level 3 even in dev)
npm run tauri build    # installer in src-tauri/target/release/bundle
cd src-tauri && cargo test --lib   # engine unit tests
```

Windows build requirements: Node.js 22.18+ (Node 24 recommended), stable Rust with the MSVC
toolchain, Microsoft C++ Build Tools, and WebView2. Windows is the tested platform for this
preview. No music, streaming service, or account is bundled.

Project code is licensed under [MIT](LICENSE). See [Third-party dependencies](THIRD_PARTY.md)
for the scope of that license and notes for downstream distributors.

---

## 1. Architecture

| Layer | Tech | Why |
|---|---|---|
| Shell | **Tauri 2** | Native window (~10 MB) with transparency and Mica/Acrylic/vibrancy. No bundled Chromium. |
| Audio engine | **Rust**, own threads | Playback processing does not run on the UI thread. |
| Decode | `symphonia` (FLAC, ALAC, WAV, AIFF, MP3, AAC, Vorbis) + in-house **DSF/DSD** decoder | Pure Rust. Gapless trimming of MP3/AAC encoder delay/padding. |
| Resample | `rubato` 256-tap sinc | Only when device rate ≠ source rate. |
| Time-stretch | in-house **WSOLA** | Speed 0.5–2× with pitch preserved. Bypassed at 1.0×. |
| Output | `cpal` (shared) + raw **WASAPI exclusive** (`wasapi`) | Bit-perfect path at the track's native rate. |
| Analysis | `rustfft` + BS.1770 K-weighting | 60 fps frames over a Tauri IPC `Channel`. |
| Metadata | `lofty` (ID3v2/Vorbis/MP4/APE), `id3` (DSF), own CUE + LRC parsers, `chardetng` (GBK/Big5/Shift-JIS sidecars) | |
| UI | React 19 + TypeScript, Tailwind 4, **Motion** (Framer Motion), Zustand | Spring physics and layout animation. Compositor-only transforms hold 120 Hz. |

```
            ┌──────────────── engine thread (audio/engine.rs) ────────────────┐
 commands → │ Queue ─▶ Deck(cur)  Source → WSOLA? → Resampler? ┐                │
 (IPC)      │          Deck(next, preloaded 30 s early) ───────┴▶ mix/gapless │
            │                                  ▶ DSP chain (EQ/crossfeed/width/limiter)
            │                                  ▶ SPSC ring (rtrb, ~200 ms)    │
            └──────────────────────────────────────────┬─────────────────────┘
                                                       ▼
            device thread (audio/output.rs): pop → pause/volume ramps → DAC
                                  │ tap (pre-volume)
                                  ▼
            analysis thread (audio/analysis.rs): FFT · scope · peak/RMS · LUFS M/S/I
                                  │ 60 fps Channel<AnalysisFrame> (one per window)
                                  ▼
            UI: visualizers read a mutable bus inside rAF, so there's no React re-render per frame
```

**Position accuracy.** The engine records a `Segment` at the device-frame index where each
track change, seek, or speed change becomes *audible*. The UI position is computed from the
backend playback clock, separately from frames submitted to the device. Shared output uses
CPAL's predicted playback timestamps; exclusive output uses the WASAPI audio clock. Rate
changes wait for that clock to drain the old stream. Driver timing and physical DAC latency
still require real-device validation.

### Playback state machine
`Stopped ⇄ Playing ⇄ Paused`. Pause and resume are ~8 ms gain ramps in the device callback
(no pop, no re-buffering). Seeks flush the ring with a 96-frame fade-out, then a 256-frame
fade-in. **Gapless:** when the current deck runs dry mid-chunk, the preloaded next deck fills the
rest of the same chunk. **Crossfade:** equal-power, optionally skipped inside an album.
**Scrubbing:** while dragging, the engine replays 60 ms-spaced grains at normal speed from the
pointer position, so you hear the music at its real pitch. **Shuffle** reorders "Up Next" and
restores the original order when turned off. **Repeat** has off/all/one modes, and manual
*next* overrides repeat-one.

### Bit-perfect
Studio → Output → *Exclusive mode* + *Lock to source rate*. The device is reopened at each
track's native rate. Integer formats are tried first (24-in-32, 24, 32, float, 16). With EQ/DSP
off, speed 1.0× and volume 100%, samples pass through untouched. 16/24-bit PCM survives the
f32 round-trip exactly. The Output panel shows the live signal path and a **BIT-PERFECT** badge.
The badge is conservative: it is withheld during crossfades, for DSD (converted to PCM),
multichannel sources (downmixed to stereo), lossy formats, 32-bit sources, and whenever the
device only accepted a narrower format than the source (e.g. 24-bit into 16-bit).

## 2. Mode morph (`src/App.tsx`, `components/minimal`, `components/pro`)
* Both modes render inside one `<LayoutGroup>`. Artwork, title/meta, transport and scrubber
  carry the same `layoutId` in both trees. When the mode flips, Motion measures the old and new
  boxes and animates a transform between them (FLIP) with the `springs.morph` spring
  (stiffness 260, damping 32).
* Studio panels enter with a staggered spring. Panel swaps animate through `layout`.
* The audio engine is a separate Rust thread fed by a lock-free ring, so remounting React trees
  can't interrupt audio.

## 3. Transparency system (`src/lib/appearance.ts`, `src/index.css`)
* The Tauri window is `transparent` with native **Mica / Acrylic / Tabbed / Blur** (Windows) or
  **NSVisualEffectView** (macOS) through `window-vibrancy`.
* All knobs are CSS custom properties on `:root`. A slider writes the property, and the
  compositor restyles on the next frame with no React work:
  `--win-alpha` (app backdrop opacity → how much native material shows), `--glass-alpha`,
  `--glass-blur` (`backdrop-filter` radius), `--mesh-blur`, `--ui-alpha`.
* The dynamic background is a WebGL fragment shader: 4 artwork-palette colour fields with
  domain warping and dithering, rendered at 35 % resolution. The palette cross-fades on each
  track change.
* Squircles use native `corner-shape: squircle` in WebView2. Engines without it fall back to a
  superellipse `clip-path` path (`components/Squircle.tsx`).

## 4. Core audio pipeline (`src-tauri/src/audio`)
| File | Role |
|---|---|
| `engine.rs` | State machine, decks, gapless/crossfade, seeking/scrubbing, rate-lock reopen, snapshots |
| `output.rs` | RT renderer, cpal backend, WASAPI exclusive backend, segment map |
| `analysis.rs` | FFT (8192, 96 log bands), vectorscope, correlation, peak/RMS, EBU R128 M/S/I |
| `source.rs` | Symphonia decoding, sample-accurate bounded sources (CUE), downmix |
| `dsd.rs` | DSF parser + DSD→PCM (384-tap FIR via byte lookup tables → 176.4/192 kHz) |
| `dsp.rs` | RBJ biquads (f64 state), crossfeed, M/S width, limiter, reorderable chain |
| `resample.rs`, `stretch.rs` | Streaming sinc resampler, WSOLA |
| `queue.rs` | Queue, shuffle, repeat |

Library (`src-tauri/src/library`): parallel folder scan, `.cue` sheets and **embedded
CUESHEET** tags split into virtual tracks, covers (embedded or folder image, served through an
`art://` protocol), lyrics (sidecar `.lrc`, embedded USLT/LYRICS, enhanced word timing).

## Languages, About, sidebar
* Click **OA Music** (top-left) for the brand menu: English, 简体中文, Русский, Español, Français,
  Deutsch (switches live, remembered, and followed by detached panel windows) and **About**
  (Lithos · feedback at adnovel.xin · live engine/output status).
* Locales live in `src/i18n/locales/*.ts`. `en.ts` is the source of truth, and every other locale
  is typed against it, so a missing key fails `tsc`.
* Listen mode has a left drawer (sidebar button, top-left) with Import Folder / Add Music Files,
  a dropzone that queues OS drops, and tabs for the queue, playlists, and the album-grouped
  library. A single click plays.
* Renaming, creating, and deleting playlists use in-app dialogs (`components/Dialog.tsx`) instead of
  `window.prompt`/`confirm`.

## Gestures & shortcuts
* Listen: drag or two-finger-swipe the artwork to skip. Pinch in/out opens/closes the queue.
  Controls fade after 3 s idle and come back on hover. Click a lyric line to seek.
* Space play/pause · ←/→ seek 5 s · Ctrl+←/→ prev/next · ↑/↓ volume · Ctrl+M toggle mode.
* Drop files/folders on the window to play (Shift adds to the queue). In the library,
  double-click plays, right-click plays next, and dragging to the queue or a playlist adds tracks.

## Known limits
* Internal processing is stereo. Multichannel files are folded down.
* DSD is converted to PCM (no DoP/native DSD output yet).
* Exclusive mode is Windows-only. macOS uses CoreAudio shared mode through cpal (hog mode
  and integer mode are not implemented yet).


## Reliability and testing

Regression tests cover malformed DSF/CUE input, gapless playback state, shuffle order,
multichannel downmix, time stretching, failed library scans and saves, and synchronization
between panels. Device timing and failed startup are also exercised with simulated output.

EQ and the virtual library observe actual viewport sizes. The Squircle fallback measures the
border box, including padding. Narrow EQ controls wrap, and small detached panels can scroll.
Track rows support keyboard playback/selection and context menus; dialogs and menus contain
focus and restore their opener after closing animations. Backend notices have stable error
codes translated in all six languages, while retaining diagnostic details. Production CSP
allows the local UI, IPC and artwork protocol and blocks unapproved scripts.

### Reproduce validation

```powershell
npm.cmd test
npm.cmd run build
npm.cmd run test:ui
cd src-tauri
cargo test --lib --locked
cargo build --locked
```

`test:ui` starts its own local servers on 1422/1423 and uses installed Microsoft Edge. On
another system, install Playwright Chromium and set `OA_BROWSER=chromium`. The browser
fixtures execute the actual frontend/store/components with mocked native IPC; Rust tests
exercise the actual store and decoder. They do not establish real-device audio performance.
UI results and screenshots are written under `artifacts/qa/` (ignored by Git).

Real DACs, exclusive-mode playback, hot-plug recovery, and physical latency still need
hardware validation. A driver that never returns cannot be forcibly terminated safely by
the timeout cleanup.

Implementation references: [Sony DSF format specification](https://dsd-guide.com/sites/default/files/white-papers/DSFFileFormatSpec_E.pdf),
[CPAL playback timestamps](https://docs.rs/cpal/0.15.3/cpal/struct.OutputStreamTimestamp.html),
[WASAPI audio clock](https://docs.rs/wasapi/0.19.0/wasapi/struct.AudioClock.html),
[Tauri CSP configuration](https://v2.tauri.app/security/csp/).

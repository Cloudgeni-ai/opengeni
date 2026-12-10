//! Who speaks in each 10 ms of a recording: NVIDIA's Nemotron 3 Diarization,
//! a Streaming Sortformer for up to eight speakers, as an ONNX export of one
//! streaming step (`sortformer.onnx`).
//!
//! The graph takes 30.4 s of log-mel frames (a 27.2 s chunk and 3.2 s of
//! what follows it) together with the model's memory of the recording so far:
//! a speaker cache of the frames that best stand for each speaker heard, and
//! a FIFO of the latest frames. It returns each speaker's probability per
//! frame. The mel frontend and the memory's update between steps (NeMo's
//! `SortformerModules.streaming_update_async` and its cache compression) run
//! here, in the model's offline profile.
//!
//! The memory is small (about 0.6 MB), so a recording still being made is
//! gone through as it arrives: [`Stream`] holds where it got to and is kept
//! between runs, and the next run starts from there. A chunk runs only once
//! its following 3.2 s have arrived, so a recording gone through in parts
//! gets the same result as one gone through at once.

use crate::audio::Audio;
use crate::models::Result;
use ort::environment::Environment;
use ort::session::Session;
use ort::value::Tensor;
use rustfft::{Fft, FftPlanner, num_complex::Complex};
use std::path::Path;
use std::sync::Arc;

/// The most speakers one recording's audio can hold apart.
pub const SPEAKERS: usize = 8;
/// Samples per probability frame (10 ms at 16 kHz).
pub const HOP: usize = 160;
/// The model files, in the models directory.
pub const MODEL: &str = "sortformer.onnx";
pub const FILTERBANK: &str = "sortformer-mel-filterbank.f32";
pub const SILENCE: &str = "sortformer-silence.f32";

const DIM: usize = 512;
const CACHE: usize = 264;
const FIFO: usize = 40;
/// The chunk and its right context, in 80 ms frames.
const CHUNK: usize = 340;
const RIGHT: usize = 40;
/// Mel frames (10 ms) per model frame (80 ms).
const SUBSAMPLING: usize = 8;
const UPDATE: usize = 300;
const MELS: usize = 128;
const FFT_SIZE: usize = 512;
const BINS: usize = FFT_SIZE / 2 + 1;
const WINDOW: usize = 400;
const INPUT_FRAMES: usize = (CHUNK + RIGHT) * SUBSAMPLING;
/// Cache compression, as NeMo's defaults for this model.
const SILENCE_PER_SPEAKER: usize = 1;
const PRED_FLOOR: f32 = 0.25;
const LATEST_BOOST: f32 = 0.05;
const STRONG_BOOST_RATE: f32 = 0.75;
const WEAK_BOOST_RATE: f32 = 1.5;
const MIN_POSITIVE_RATE: f32 = 0.5;

/// Spare audio a chunk waits for past its right context while the recording
/// grows: the end of a growing recording's decoded audio may still change
/// slightly once more of it arrives.
const SPARE_SAMPLES: usize = 16_000;

pub struct Sortformer {
    session: Session,
    filterbank: Vec<f32>,
    silence: Vec<f32>,
    fft: Arc<dyn Fft<f32>>,
    window: Vec<f32>,
}

fn read_f32(path: &Path, count: usize) -> Result<Vec<f32>> {
    let bytes =
        std::fs::read(path).map_err(|error| format!("reading {}: {error}", path.display()))?;
    if bytes.len() != count * 4 {
        return Err(format!(
            "{} holds {} bytes, not {}",
            path.display(),
            bytes.len(),
            count * 4
        ));
    }
    Ok(bytes
        .chunks_exact(4)
        .map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]]))
        .collect())
}

impl Sortformer {
    pub fn load(env: &Environment, dir: &Path, threads: usize) -> Result<Self> {
        let session = crate::models::session(env, &dir.join(MODEL), threads)?;
        let filterbank = read_f32(&dir.join(FILTERBANK), MELS * BINS)?;
        let silence = read_f32(&dir.join(SILENCE), DIM)?;
        // A symmetric 400-point Hann window centred in the 512-point frame.
        let mut window = vec![0f32; FFT_SIZE];
        let offset = (FFT_SIZE - WINDOW) / 2;
        for i in 0..WINDOW {
            window[offset + i] = (0.5
                - 0.5 * (2.0 * std::f64::consts::PI * i as f64 / (WINDOW - 1) as f64).cos())
                as f32;
        }
        Ok(Self {
            session,
            filterbank,
            silence,
            fft: FftPlanner::<f32>::new().plan_fft_forward(FFT_SIZE),
            window,
        })
    }

    /// Log-mel features of frames `frames` of `samples`, frame-major, as
    /// NeMo computes them over the whole recording: 0.97 pre-emphasis, frames
    /// centred on every 160th sample with zeros past either end, the power
    /// spectrum through the filterbank and `ln(x + 2^-24)`. Each frame needs
    /// only the samples around it, so any stretch can be computed alone.
    fn mel(&self, samples: &Audio, frames: std::ops::Range<usize>) -> Vec<f32> {
        let emphasized = |t: isize| -> f32 {
            if t < 0 || t as usize >= samples.len() {
                0.0
            } else if t == 0 {
                samples.at(0)
            } else {
                samples.at(t as usize) - 0.97 * samples.at(t as usize - 1)
            }
        };
        let guard = 2f32.powi(-24);
        let mut out = vec![0f32; frames.len() * MELS];
        let mut buffer = vec![Complex::new(0f32, 0f32); FFT_SIZE];
        let mut power = [0f32; BINS];
        for (row, frame) in frames.enumerate() {
            let start = (frame * HOP) as isize - (FFT_SIZE / 2) as isize;
            for (k, value) in buffer.iter_mut().enumerate() {
                *value = Complex::new(emphasized(start + k as isize) * self.window[k], 0.0);
            }
            self.fft.process(&mut buffer);
            for (k, bin) in power.iter_mut().enumerate() {
                *bin = buffer[k].norm_sqr();
            }
            for (m, filter) in self.filterbank.chunks_exact(BINS).enumerate() {
                let energy: f32 = filter.iter().zip(&power).map(|(w, p)| w * p).sum();
                out[row * MELS + m] = (energy + guard).ln();
            }
        }
        out
    }

    /// Go through the chunks of `samples` that `stream` has not been through
    /// yet. While the recording is still being made (`ended` false), only
    /// chunks whose right context, and a second past it, have arrived; once
    /// it has ended, all the rest. Returns how many chunks ran.
    pub fn advance(&mut self, stream: &mut Stream, samples: &Audio, ended: bool) -> Result<usize> {
        if stream.ended {
            return Ok(0);
        }
        // NeMo's frame count, padded to a multiple of 16 with empty frames.
        let valid_frames = samples.len() / HOP + 1;
        let padded_frames = valid_frames.div_ceil(16) * 16;
        let mut ran = 0;
        loop {
            let start = stream.next_frame;
            if ended {
                if start >= padded_frames {
                    break;
                }
            } else {
                // The last frame this chunk reads needs the samples up to
                // 256 past its centre.
                let last = start + INPUT_FRAMES - 1;
                if last * HOP + FFT_SIZE / 2 + SPARE_SAMPLES > samples.len() {
                    break;
                }
            }
            let end = (start + CHUNK * SUBSAMPLING).min(padded_frames);
            let right = (RIGHT * SUBSAMPLING).min(padded_frames - end);
            let length = end + right - start;
            let valid = valid_frames.saturating_sub(start).min(length);
            let mut input = vec![0f32; INPUT_FRAMES * MELS];
            let computed = valid_frames.min(end + right).saturating_sub(start);
            input[..computed * MELS].copy_from_slice(&self.mel(samples, start..start + computed));
            let right_encoded = right.div_ceil(SUBSAMPLING);
            let max_chunk = (length.div_ceil(SUBSAMPLING) - right_encoded).min(CHUNK);
            self.step(stream, input, valid, max_chunk)?;
            stream.next_frame = end;
            ran += 1;
        }
        if ended {
            stream.probabilities.truncate(valid_frames * SPEAKERS);
            stream.ended = true;
        }
        Ok(ran)
    }

    /// One streaming step: run the graph on a chunk, keep its 10 ms
    /// probabilities and update the speaker cache and FIFO.
    fn step(
        &mut self,
        stream: &mut Stream,
        input: Vec<f32>,
        valid: usize,
        max_chunk: usize,
    ) -> Result<()> {
        let err = |context: &'static str| move |error: ort::Error| format!("{context}: {error}");
        let outputs = self
            .session
            .run(ort::inputs![
                "chunk" => Tensor::from_array(([1usize, INPUT_FRAMES, MELS], input)).map_err(err("chunk"))?,
                "chunk_lengths" => Tensor::from_array(([1usize], vec![valid as i64])).map_err(err("chunk_lengths"))?,
                "spkcache" => Tensor::from_array(([1usize, CACHE, DIM], stream.cache.clone())).map_err(err("spkcache"))?,
                "spkcache_lengths" => Tensor::from_array(([1usize], vec![stream.cache_len as i64])).map_err(err("spkcache_lengths"))?,
                "fifo" => Tensor::from_array(([1usize, FIFO, DIM], stream.fifo.clone())).map_err(err("fifo"))?,
                "fifo_lengths" => Tensor::from_array(([1usize], vec![stream.fifo_len as i64])).map_err(err("fifo_lengths"))?,
            ])
            .map_err(err("speaker model"))?;
        let tensor = |name: &str| -> Result<Vec<f32>> {
            let (_, values) = outputs[name]
                .try_extract_tensor::<f32>()
                .map_err(|error| format!("{name}: {error}"))?;
            Ok(values.to_vec())
        };
        let length = |name: &str| -> Result<usize> {
            let (_, values) = outputs[name]
                .try_extract_tensor::<i64>()
                .map_err(|error| format!("{name}: {error}"))?;
            Ok(values.first().copied().unwrap_or(0).max(0) as usize)
        };
        let mut preds = tensor("preds")?;
        let preds_hr = tensor("preds_hr")?;
        let chunk_embs = tensor("chunk_embs")?;
        let chunk_len = length("chunk_emb_lengths")?.min(max_chunk);
        let encoded = length("encoded_lengths")?;
        let rows = preds.len() / SPEAKERS;
        for t in encoded.min(rows)..rows {
            preds[t * SPEAKERS..(t + 1) * SPEAKERS].fill(0.0);
        }

        // This chunk's 10 ms probabilities, from before the memory changes.
        let from = (stream.cache_len + stream.fifo_len) * SUBSAMPLING * SPEAKERS;
        let to = from + chunk_len * SUBSAMPLING * SPEAKERS;
        let hr = preds_hr
            .get(from..to)
            .ok_or("the speaker model returned too few frames")?;
        stream.probabilities.extend(hr.iter().map(|&p| quantize(p)));

        let row = |t: usize| &preds[t * SPEAKERS..(t + 1) * SPEAKERS];
        // The FIFO with the chunk after it.
        let combined = stream.fifo_len + chunk_len;
        let mut queue = Vec::with_capacity(combined * DIM);
        let mut queue_preds = Vec::with_capacity(combined * SPEAKERS);
        queue.extend_from_slice(&stream.fifo[..stream.fifo_len * DIM]);
        for t in 0..stream.fifo_len {
            queue_preds.extend_from_slice(row(stream.cache_len + t));
        }
        queue.extend_from_slice(&chunk_embs[..chunk_len * DIM]);
        for t in 0..chunk_len {
            queue_preds.extend_from_slice(row(stream.cache_len + stream.fifo_len + t));
        }
        // Frames that leave the FIFO for the speaker cache.
        let pop = if chunk_len == 0 {
            stream.fifo_len
        } else if combined > FIFO {
            combined.min(UPDATE.max(combined - FIFO))
        } else {
            0
        };
        let mut fifo = vec![0f32; FIFO * DIM];
        fifo[..(combined - pop) * DIM].copy_from_slice(&queue[pop * DIM..combined * DIM]);

        let max_pop = UPDATE.max(FIFO).max(max_chunk).min(max_chunk + FIFO);
        let updated = stream.cache_len + pop;
        let overflows = updated > CACHE;
        // Until the cache is first compressed, its predictions are the ones
        // the model just gave for it.
        let current_cache_preds: Vec<f32> = (0..stream.cache_len).flat_map(row).copied().collect();
        let cache_preds = if stream.compressed || !overflows {
            &stream.cache_preds[..stream.cache_len * SPEAKERS]
        } else {
            &current_cache_preds[..]
        };
        let candidates = CACHE + max_pop;
        let mut embs = vec![0f32; candidates * DIM];
        let mut embs_preds = vec![0f32; candidates * SPEAKERS];
        let at = stream.cache_len;
        embs[..at * DIM].copy_from_slice(&stream.cache[..at * DIM]);
        embs_preds[..at * SPEAKERS].copy_from_slice(cache_preds);
        embs[at * DIM..(at + pop) * DIM].copy_from_slice(&queue[..pop * DIM]);
        embs_preds[at * SPEAKERS..(at + pop) * SPEAKERS]
            .copy_from_slice(&queue_preds[..pop * SPEAKERS]);
        if overflows {
            let (cache, cache_preds) = compress(&embs, &embs_preds, candidates, &self.silence);
            stream.cache = cache;
            stream.cache_preds = cache_preds;
            stream.compressed = true;
        } else {
            embs.truncate(CACHE * DIM);
            embs_preds.truncate(CACHE * SPEAKERS);
            stream.cache = embs;
            stream.cache_preds = embs_preds;
        }
        stream.cache_len = updated.min(CACHE);
        stream.fifo = fifo;
        stream.fifo_len = combined - pop;
        Ok(())
    }
}

/// A probability kept in a byte: 0 to 255 for 0 to 1.
fn quantize(probability: f32) -> u8 {
    (probability.clamp(0.0, 1.0) * 255.0).round() as u8
}

fn log_floor(value: f32) -> f32 {
    value.max(PRED_FLOOR).ln()
}

/// NeMo's `_compress_spkcache` with the learned silence embedding: keep
/// the `CACHE` frames among `count` that best stand for each speaker, about
/// as many per speaker, with a silence frame for each.
fn compress(embs: &[f32], preds: &[f32], count: usize, silence: &[f32]) -> (Vec<f32>, Vec<f32>) {
    let per_speaker = CACHE / SPEAKERS - SILENCE_PER_SPEAKER;
    let strong = (per_speaker as f32 * STRONG_BOOST_RATE).floor() as usize;
    let weak = (per_speaker as f32 * WEAK_BOOST_RATE).floor() as usize;
    let min_positive = (per_speaker as f32 * MIN_POSITIVE_RATE).floor() as usize;
    let half = 0.5f32.ln();
    let mut scores = vec![0f32; count * SPEAKERS];
    for t in 0..count {
        let p = &preds[t * SPEAKERS..(t + 1) * SPEAKERS];
        let others: f32 = p.iter().map(|&x| log_floor(1.0 - x)).sum();
        for s in 0..SPEAKERS {
            scores[t * SPEAKERS + s] = if p[s] <= 0.5 {
                f32::NEG_INFINITY
            } else {
                log_floor(p[s]) - log_floor(1.0 - p[s]) + others - half
            };
        }
    }
    for s in 0..SPEAKERS {
        let positive = (0..count)
            .filter(|&t| scores[t * SPEAKERS + s] > 0.0)
            .count();
        if positive >= min_positive {
            for t in 0..count {
                let score = &mut scores[t * SPEAKERS + s];
                if score.is_finite() && *score <= 0.0 {
                    *score = f32::NEG_INFINITY;
                }
            }
        }
    }
    for t in CACHE..count {
        for s in 0..SPEAKERS {
            scores[t * SPEAKERS + s] += LATEST_BOOST;
        }
    }
    let mut order: Vec<usize> = (0..count).collect();
    for (boosted, scale) in [(strong, 2.0f32), (weak, 1.0f32)] {
        for s in 0..SPEAKERS {
            order.sort_by(|&a, &b| scores[b * SPEAKERS + s].total_cmp(&scores[a * SPEAKERS + s]));
            for &t in order.iter().take(boosted) {
                scores[t * SPEAKERS + s] -= scale * half;
            }
            order.sort_unstable();
        }
    }
    // Every speaker's frames in a row, each row ending in silence frames
    // that always rank first.
    let row = count + SILENCE_PER_SPEAKER;
    let mut ranked: Vec<(f32, usize)> = Vec::with_capacity(row * SPEAKERS);
    for s in 0..SPEAKERS {
        for t in 0..row {
            let score = if t < count {
                scores[t * SPEAKERS + s]
            } else {
                f32::INFINITY
            };
            ranked.push((score, s * row + t));
        }
    }
    ranked.sort_by(|a, b| b.0.total_cmp(&a.0).then(a.1.cmp(&b.1)));
    let mut chosen: Vec<usize> = ranked[..CACHE]
        .iter()
        .map(|&(score, index)| {
            if score == f32::NEG_INFINITY {
                usize::MAX
            } else {
                index
            }
        })
        .collect();
    chosen.sort_unstable();
    let mut cache = vec![0f32; CACHE * DIM];
    let mut cache_preds = vec![0f32; CACHE * SPEAKERS];
    for (slot, &index) in chosen.iter().enumerate() {
        if index == usize::MAX || index % row >= count {
            cache[slot * DIM..(slot + 1) * DIM].copy_from_slice(silence);
        } else {
            let t = index % row;
            cache[slot * DIM..(slot + 1) * DIM].copy_from_slice(&embs[t * DIM..(t + 1) * DIM]);
            cache_preds[slot * SPEAKERS..(slot + 1) * SPEAKERS]
                .copy_from_slice(&preds[t * SPEAKERS..(t + 1) * SPEAKERS]);
        }
    }
    (cache, cache_preds)
}

/// How far a recording has been gone through: the model's memory and every
/// speaker's probability per 10 ms frame so far.
pub struct Stream {
    /// The mel frame the next chunk starts at.
    next_frame: usize,
    cache: Vec<f32>,
    cache_preds: Vec<f32>,
    cache_len: usize,
    compressed: bool,
    fifo: Vec<f32>,
    fifo_len: usize,
    /// Frame-major, [`SPEAKERS`] a frame, each probability in a byte.
    probabilities: Vec<u8>,
    /// The last chunk ran: there is nothing more to go through.
    ended: bool,
}

const STREAM_MAGIC: &[u8; 8] = b"OGSPKSF1";

impl Default for Stream {
    fn default() -> Self {
        Self {
            next_frame: 0,
            cache: vec![0f32; CACHE * DIM],
            cache_preds: vec![0f32; CACHE * SPEAKERS],
            cache_len: 0,
            compressed: false,
            fifo: vec![0f32; FIFO * DIM],
            fifo_len: 0,
            probabilities: Vec::new(),
            ended: false,
        }
    }
}

impl Stream {
    /// Each speaker's probability per 10 ms frame, 0 to 255, frame-major.
    pub fn probabilities(&self) -> &[u8] {
        &self.probabilities
    }

    /// How many 10 ms frames have been gone through.
    pub fn frames(&self) -> usize {
        self.probabilities.len() / SPEAKERS
    }

    /// The stream as bytes: a header naming what made it (`fingerprint`) and
    /// how much audio it was made from, then the memory and probabilities.
    /// Only a stream of a recording still being made is kept.
    pub fn write(&self, fingerprint: u64, scanned_samples: u64) -> Vec<u8> {
        let mut out = Vec::with_capacity(
            64 + (self.cache.len() + self.cache_preds.len() + self.fifo.len()) * 4
                + self.probabilities.len(),
        );
        out.extend_from_slice(STREAM_MAGIC);
        out.extend_from_slice(&fingerprint.to_le_bytes());
        out.extend_from_slice(&scanned_samples.to_le_bytes());
        for value in [
            self.next_frame,
            self.cache_len,
            usize::from(self.compressed),
            self.fifo_len,
            self.probabilities.len(),
        ] {
            out.extend_from_slice(&(value as u64).to_le_bytes());
        }
        for value in self.cache.iter().chain(&self.cache_preds).chain(&self.fifo) {
            out.extend_from_slice(&value.to_le_bytes());
        }
        out.extend_from_slice(&self.probabilities);
        out
    }

    /// The stream in `bytes`, or None when it is damaged or was made by
    /// another model or settings (another `fingerprint`): then the recording
    /// is gone through from its start.
    pub fn read(bytes: &[u8], fingerprint: u64) -> Option<Self> {
        let mut at = 0usize;
        let mut take = |count: usize| -> Option<&[u8]> {
            let slice = bytes.get(at..at.checked_add(count)?)?;
            at += count;
            Some(slice)
        };
        if take(8)? != STREAM_MAGIC {
            return None;
        }
        let word = |slice: &[u8]| u64::from_le_bytes(slice.try_into().unwrap());
        if word(take(8)?) != fingerprint {
            return None;
        }
        let _scanned_samples = take(8)?;
        let next_frame = word(take(8)?) as usize;
        let cache_len = word(take(8)?) as usize;
        let compressed = word(take(8)?) != 0;
        let fifo_len = word(take(8)?) as usize;
        let probability_bytes = word(take(8)?) as usize;
        let mut floats = |count: usize| -> Option<Vec<f32>> {
            Some(
                take(count.checked_mul(4)?)?
                    .chunks_exact(4)
                    .map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]]))
                    .collect(),
            )
        };
        let cache = floats(CACHE * DIM)?;
        let cache_preds = floats(CACHE * SPEAKERS)?;
        let fifo = floats(FIFO * DIM)?;
        let probabilities = take(probability_bytes)?.to_vec();
        let sound = cache_len <= CACHE
            && fifo_len <= FIFO
            && probability_bytes.is_multiple_of(SPEAKERS)
            && next_frame.is_multiple_of(CHUNK * SUBSAMPLING);
        (sound && at == bytes.len()).then_some(Self {
            next_frame,
            cache,
            cache_preds,
            cache_len,
            compressed,
            fifo,
            fifo_len,
            probabilities,
            ended: false,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_stream_reads_back_what_it_wrote_and_refuses_another_fingerprint() {
        let mut stream = Stream {
            next_frame: CHUNK * SUBSAMPLING,
            cache_len: 12,
            fifo_len: 40,
            compressed: true,
            ..Stream::default()
        };
        stream.cache[5] = 0.25;
        stream.fifo[7] = -1.5;
        stream.probabilities = vec![9; CHUNK * SUBSAMPLING * SPEAKERS];
        let bytes = stream.write(42, 123_456);
        assert_eq!(&bytes[16..24], &123_456u64.to_le_bytes());
        let read = Stream::read(&bytes, 42).expect("reads back");
        assert_eq!(read.next_frame, stream.next_frame);
        assert_eq!(read.cache_len, 12);
        assert!(read.compressed);
        assert_eq!(read.fifo_len, 40);
        assert_eq!(read.cache, stream.cache);
        assert_eq!(read.fifo, stream.fifo);
        assert_eq!(read.probabilities, stream.probabilities);
        assert!(Stream::read(&bytes, 43).is_none());
        assert!(Stream::read(&bytes[..bytes.len() - 1], 42).is_none());
    }

    #[test]
    fn compression_keeps_each_speakers_surest_frames_and_a_silence_frame_each() {
        let count = CACHE + UPDATE;
        let silence = vec![7f32; DIM];
        let mut embs = vec![0f32; count * DIM];
        let mut preds = vec![0f32; count * SPEAKERS];
        for t in 0..count {
            embs[t * DIM] = t as f32;
            // Two speakers take turns; speaker 1 is surer late on.
            let s = t % 2;
            preds[t * SPEAKERS + s] = if s == 1 && t > count / 2 { 0.95 } else { 0.8 };
        }
        let (cache, cache_preds) = compress(&embs, &preds, count, &silence);
        let rows: Vec<&[f32]> = cache.chunks_exact(DIM).collect();
        let silent = rows.iter().filter(|row| row[0] == 7.0).count();
        // Six speakers never spoke: their places, and one silence frame for
        // each speaker, hold the silence embedding.
        assert!(silent >= SPEAKERS, "{silent} silence frames");
        let speaker_frames: Vec<usize> = (0..CACHE)
            .filter(|&slot| rows[slot][0] != 7.0)
            .map(|slot| {
                (0..SPEAKERS)
                    .max_by(|&a, &b| {
                        cache_preds[slot * SPEAKERS + a]
                            .total_cmp(&cache_preds[slot * SPEAKERS + b])
                    })
                    .unwrap()
            })
            .collect();
        assert!(speaker_frames.contains(&0) && speaker_frames.contains(&1));
        // Kept frames are grouped by speaker, as NeMo orders them.
        assert!(speaker_frames.windows(2).all(|pair| pair[0] <= pair[1]));
    }

    #[test]
    fn probabilities_fit_in_a_byte() {
        assert_eq!(quantize(0.0), 0);
        assert_eq!(quantize(1.0), 255);
        assert_eq!(quantize(0.5), 128);
        assert_eq!(quantize(1.5), 255);
        assert_eq!(quantize(-0.1), 0);
    }
}

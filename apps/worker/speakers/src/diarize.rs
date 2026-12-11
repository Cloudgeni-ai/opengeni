//! Who spoke when, from the Sortformer's probabilities (`sortformer.rs`):
//!
//! 1. Embed each of its speakers' clean speech, where it is sure that
//!    speaker talks alone, with the voice model (`embedding.onnx`).
//! 2. Join speakers whose voices are alike: over a long meeting the model
//!    sometimes starts a second speaker for a voice it already knows.
//! 3. Give each 10 ms frame to its likeliest speaker, when that speaker is
//!    likelier than not to be talking, and turn the frames into turns.
//!
//! The voice vectors from step 1 also recognise people again in later
//! recordings, so the voice model runs once for both.

// A piece of audio is a list of sample ranges, often of one.
#![allow(clippy::single_range_in_vec_init)]

use crate::audio::Audio;
use crate::models::{Embedder, MIN_EMBEDDING_SAMPLES, Result, cosine, normalized};
use crate::sortformer::{HOP, SPEAKERS};
use serde::Serialize;
use std::ops::Range;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

pub const SAMPLE_RATE: usize = 16_000;

#[derive(Clone, Debug)]
pub struct Options {
    /// Cosine similarity of two speakers' voices above which they are one
    /// person. On real meetings 0.75 to 0.9 join the same split voices;
    /// below 0.7 different people start to be joined.
    pub merge_similarity: f32,
    /// Most speakers to keep: the likest voices are joined until no more
    /// are left.
    pub max_speakers: usize,
    /// Exactly this many speakers when it is known: speakers are joined,
    /// likest first, down to it whatever their similarity, and no further.
    pub speakers: Option<usize>,
    /// Most clean speech per speaker that is embedded, in seconds, taken
    /// evenly from across the recording.
    pub voice_seconds: usize,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            merge_similarity: 0.8,
            max_speakers: usize::MAX,
            speakers: None,
            voice_seconds: 300,
        }
    }
}

#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct Turn {
    #[serde(rename = "startMs")]
    pub start_ms: u64,
    #[serde(rename = "endMs")]
    pub end_ms: u64,
    pub speaker: usize,
}

#[derive(Serialize, Debug, Clone)]
pub struct Speaker {
    pub speaker: usize,
    #[serde(rename = "speechMs")]
    pub speech_ms: u64,
    pub embedding: Vec<f32>,
}

#[derive(Serialize, Debug, Default)]
pub struct Diarization {
    pub turns: Vec<Turn>,
    pub speakers: Vec<Speaker>,
}

/// Clean speech: the speaker above 0.7 and everyone else at most 0.3, for
/// at least a second.
const CLEAN_SPEAKER: f32 = 0.7;
const CLEAN_OTHERS: f32 = 0.3;
const CLEAN_FRAMES: usize = 100;
/// The longest piece of audio embedded at once.
const PIECE_SAMPLES: usize = 10 * SAMPLE_RATE;

fn probability(byte: u8) -> f32 {
    f32::from(byte) / 255.0
}

/// Frames where `speaker` talks alone and surely, as runs of at least a second.
fn clean_frames(probabilities: &[u8], speaker: usize) -> Vec<Range<usize>> {
    let mut runs = Vec::new();
    let mut start = None;
    let frames = probabilities.len() / SPEAKERS;
    for t in 0..=frames {
        let clean = t < frames && {
            let row = &probabilities[t * SPEAKERS..(t + 1) * SPEAKERS];
            probability(row[speaker]) > CLEAN_SPEAKER
                && row
                    .iter()
                    .enumerate()
                    .all(|(other, &p)| other == speaker || probability(p) <= CLEAN_OTHERS)
        };
        match (clean, start) {
            (true, None) => start = Some(t),
            (false, Some(from)) => {
                if t - from >= CLEAN_FRAMES {
                    runs.push(from..t);
                }
                start = None;
            }
            _ => {}
        }
    }
    runs
}

/// The audio of `runs` (in frames) in pieces of at most ten seconds, short
/// runs packed together; with more than `most_samples` of them, pieces
/// spread evenly over the recording.
fn voice_pieces(
    runs: &[Range<usize>],
    audio_len: usize,
    most_samples: usize,
) -> Vec<Vec<Range<usize>>> {
    let mut pieces: Vec<Vec<Range<usize>>> = Vec::new();
    let mut filled = 0;
    for run in runs {
        let (from, to) = (
            (run.start * HOP).min(audio_len),
            (run.end * HOP).min(audio_len),
        );
        let mut at = from;
        while at < to {
            let stop = (at + PIECE_SAMPLES).min(to);
            if pieces.is_empty() || filled + (stop - at) > PIECE_SAMPLES {
                pieces.push(Vec::new());
                filled = 0;
            }
            pieces.last_mut().unwrap().push(at..stop);
            filled += stop - at;
            at = stop;
        }
    }
    pieces.retain(|piece| {
        piece.iter().map(ExactSizeIterator::len).sum::<usize>() >= MIN_EMBEDDING_SAMPLES
    });
    let keep = most_samples.div_ceil(PIECE_SAMPLES).max(1);
    if pieces.len() > keep {
        let total = pieces.len();
        pieces = (0..keep)
            .map(|index| std::mem::take(&mut pieces[index * total / keep]))
            .collect();
    }
    pieces
}

/// Embed `count` pieces of audio over the embedders (one per thread). Each
/// thread takes the next piece when it is free and asks `samples` for it
/// only then, so only one piece per thread is in memory at a time. The
/// vectors are as the model gives them, not unit length.
pub fn embed_all<F, S>(
    embedders: &mut [Embedder],
    count: usize,
    samples: F,
) -> Result<Vec<Vec<f32>>>
where
    F: Fn(usize) -> S + Sync,
    S: AsRef<[f32]>,
{
    let next = AtomicUsize::new(0);
    let failed = AtomicBool::new(false);
    // Each thread returns the (index, embedding) pairs it computed.
    type Done = Vec<(usize, Vec<f32>)>;
    let results: Vec<Result<Done>> = std::thread::scope(|scope| {
        let handles: Vec<_> = embedders
            .iter_mut()
            .take(count.max(1))
            .map(|embedder| {
                let (next, failed, samples) = (&next, &failed, &samples);
                scope.spawn(move || {
                    let mut done = Vec::new();
                    loop {
                        let index = next.fetch_add(1, Ordering::Relaxed);
                        if index >= count || failed.load(Ordering::Relaxed) {
                            return Ok(done);
                        }
                        match embedder.embed_raw(samples(index).as_ref()) {
                            Ok(vector) => done.push((index, vector)),
                            Err(error) => {
                                failed.store(true, Ordering::Relaxed);
                                return Err(error);
                            }
                        }
                    }
                })
            })
            .collect();
        handles
            .into_iter()
            .map(|handle| handle.join().expect("embedding thread"))
            .collect()
    });
    let mut out = vec![Vec::new(); count];
    for result in results {
        for (index, vector) in result? {
            out[index] = vector;
        }
    }
    Ok(out)
}

/// The unit voice vector of `pieces`: each piece embedded, made unit
/// length and weighted by its length.
fn voice_vector(
    embedders: &mut [Embedder],
    audio: &Audio,
    pieces: &[Vec<Range<usize>>],
) -> Result<Option<Vec<f32>>> {
    if pieces.is_empty() {
        return Ok(None);
    }
    let gather = |piece: &[Range<usize>]| -> Vec<f32> {
        piece
            .iter()
            .flat_map(|run| audio.range(run.clone()))
            .collect()
    };
    let vectors = embed_all(embedders, pieces.len(), |index| gather(&pieces[index]))?;
    let mut sum = vec![0f32; vectors[0].len()];
    for (vector, piece) in vectors.into_iter().zip(pieces) {
        let weight = piece.iter().map(ExactSizeIterator::len).sum::<usize>() as f32;
        for (total, value) in sum.iter_mut().zip(normalized(vector)) {
            *total += value * weight;
        }
    }
    Ok(Some(normalized(sum)))
}

/// Speakers joined into one person.
#[derive(Clone, Debug)]
struct Group {
    members: Vec<usize>,
    /// The members' unit voice vectors, each weighted by its clean speech.
    voice: Option<Vec<f32>>,
    /// Left out: too little of them to be a speaker of their own.
    dropped: bool,
}

/// The likest pair of groups with voices among `among`, and its similarity.
fn likest(groups: &[Group], among: &[usize]) -> Option<(usize, usize, f32)> {
    let mut best: Option<(usize, usize, f32)> = None;
    for (i, &a) in among.iter().enumerate() {
        for &b in &among[i + 1..] {
            let (Some(left), Some(right)) = (&groups[a].voice, &groups[b].voice) else {
                continue;
            };
            let similarity = cosine(&normalized(left.clone()), &normalized(right.clone()));
            if best.is_none_or(|(_, _, most)| similarity > most) {
                best = Some((a, b, similarity));
            }
        }
    }
    best
}

fn join(groups: &mut Vec<Group>, keep: usize, other: usize) {
    let other_group = groups.remove(other);
    let keep = if other < keep { keep - 1 } else { keep };
    let group = &mut groups[keep];
    group.members.extend(other_group.members);
    group.voice = match (group.voice.take(), other_group.voice) {
        (Some(left), Some(right)) => Some(left.iter().zip(&right).map(|(a, b)| a + b).collect()),
        (left, right) => left.or(right),
    };
}

/// Per frame, the speaking group (its index in `groups`) or None for
/// silence: the likeliest group, by its likeliest member, when it is
/// likelier than not to be talking.
fn winners(probabilities: &[u8], groups: &[Group]) -> Vec<Option<usize>> {
    probabilities
        .chunks_exact(SPEAKERS)
        .map(|row| {
            let mut best: Option<(usize, u8)> = None;
            for (index, group) in groups.iter().enumerate() {
                if group.dropped {
                    continue;
                }
                let p = group.members.iter().map(|&s| row[s]).max().unwrap_or(0);
                if best.is_none_or(|(_, most)| p > most) {
                    best = Some((index, p));
                }
            }
            best.filter(|&(_, p)| probability(p) > 0.5)
                .map(|(index, _)| index)
        })
        .collect()
}

/// The groups that win at least one frame.
fn active(probabilities: &[u8], groups: &[Group]) -> Vec<usize> {
    let mut speaks = vec![0usize; groups.len()];
    for index in winners(probabilities, groups).into_iter().flatten() {
        speaks[index] += 1;
    }
    (0..groups.len())
        .filter(|&index| speaks[index] > 0)
        .collect()
}

/// Join and drop groups until at most `limit` of them speak.
fn limit_speakers(probabilities: &[u8], groups: &mut Vec<Group>, weights: &[f32], limit: usize) {
    loop {
        let speaking = active(probabilities, groups);
        if speaking.len() <= limit.max(1) {
            return;
        }
        // A speaker with no clean second at all can't be compared by voice:
        // the one with the least of it gives its frames to the others first.
        let voiceless = speaking
            .iter()
            .copied()
            .filter(|&index| groups[index].voice.is_none())
            .min_by(|&a, &b| {
                let speech = |index: usize| -> f32 {
                    groups[index].members.iter().map(|&s| weights[s]).sum()
                };
                speech(a).total_cmp(&speech(b))
            });
        if let Some(index) = voiceless {
            groups[index].dropped = true;
        } else if let Some((a, b, _)) = likest(groups, &speaking) {
            join(groups, a, b);
        } else {
            return;
        }
    }
}

/// Turn the Sortformer's per-frame probabilities into turns and voices.
pub fn diarize(
    probabilities: &[u8],
    embedders: &mut [Embedder],
    audio: &Audio,
    options: &Options,
) -> Result<Diarization> {
    // 1. Each model speaker's voice, from their clean speech.
    let mut groups = Vec::with_capacity(SPEAKERS);
    let mut weights = vec![0f32; SPEAKERS];
    for speaker in 0..SPEAKERS {
        let runs = clean_frames(probabilities, speaker);
        let clean_ms: usize = runs
            .iter()
            .map(|run| run.len() * HOP * 1000 / SAMPLE_RATE)
            .sum();
        let pieces = voice_pieces(&runs, audio.len(), options.voice_seconds * SAMPLE_RATE);
        let voice = voice_vector(embedders, audio, &pieces)?;
        weights[speaker] = clean_ms as f32;
        groups.push(Group {
            members: vec![speaker],
            voice: voice.map(|vector| vector.iter().map(|value| value * clean_ms as f32).collect()),
            dropped: false,
        });
    }
    // 2. Join alike voices, unless the head count is known.
    if options.speakers.is_none() {
        let all: Vec<usize> = (0..groups.len()).collect();
        let mut among = all;
        while let Some((a, b, similarity)) = likest(&groups, &among) {
            if similarity <= options.merge_similarity {
                break;
            }
            join(&mut groups, a, b);
            among = (0..groups.len()).collect();
        }
    }
    limit_speakers(
        probabilities,
        &mut groups,
        &weights,
        options.speakers.unwrap_or(options.max_speakers),
    );
    // 3. Frames into turns, speakers numbered as they first speak.
    let mut numbers: Vec<Option<usize>> = vec![None; groups.len()];
    let mut order: Vec<usize> = Vec::new();
    let mut turns: Vec<Turn> = Vec::new();
    let frame_ms = |frame: usize| (frame * HOP * 1000 / SAMPLE_RATE) as u64;
    let won = winners(probabilities, &groups);
    let mut start = 0;
    for t in 1..=won.len() {
        if t < won.len() && won[t] == won[start] {
            continue;
        }
        if let Some(group) = won[start] {
            let speaker = *numbers[group].get_or_insert_with(|| {
                order.push(group);
                order.len() - 1
            });
            turns.push(Turn {
                start_ms: frame_ms(start),
                end_ms: frame_ms(t),
                speaker,
            });
        }
        start = t;
    }
    let mut speakers = Vec::with_capacity(order.len());
    for (speaker, &group) in order.iter().enumerate() {
        let speech_ms = turns
            .iter()
            .filter(|turn| turn.speaker == speaker)
            .map(|turn| turn.end_ms - turn.start_ms)
            .sum();
        let embedding = match &groups[group].voice {
            Some(voice) => normalized(voice.clone()),
            // Never clean for a whole second: their longest turns.
            None => {
                let pieces = turn_pieces(&turns, speaker, audio.len());
                voice_vector(embedders, audio, &pieces)?.unwrap_or_default()
            }
        };
        speakers.push(Speaker {
            speaker,
            speech_ms,
            embedding,
        });
    }
    Ok(Diarization { turns, speakers })
}

/// The audio for the voice of a speaker never clean for a second: up to two
/// minutes of their longest turns in pieces of at most ten seconds, or, when
/// those are too short to embed, the audio around the longest.
fn turn_pieces(turns: &[Turn], speaker: usize, audio_len: usize) -> Vec<Vec<Range<usize>>> {
    const MOST_MS: u64 = 120_000;
    let to_sample = |ms: u64| ((ms as usize) * SAMPLE_RATE / 1000).min(audio_len);
    let mut own: Vec<(u64, u64)> = turns
        .iter()
        .filter(|turn| turn.speaker == speaker)
        .map(|turn| (turn.start_ms, turn.end_ms))
        .collect();
    own.sort_by_key(|(from, to)| std::cmp::Reverse(to - from));
    let mut pieces = Vec::new();
    let mut total = 0;
    for &(from, to) in &own {
        if total >= MOST_MS {
            break;
        }
        let to = to.min(from + (MOST_MS - total));
        let (start, end) = (to_sample(from), to_sample(to));
        let mut at = start;
        while end.saturating_sub(at) >= MIN_EMBEDDING_SAMPLES {
            let stop = (at + PIECE_SAMPLES).min(end);
            pieces.push(vec![at..stop]);
            at = stop;
        }
        total += to - from;
    }
    if !pieces.is_empty() || audio_len < MIN_EMBEDDING_SAMPLES {
        return pieces;
    }
    let (from, to) = own.first().copied().unwrap_or((0, 0));
    let middle = (to_sample(from) + to_sample(to)) / 2;
    let start = middle
        .saturating_sub(MIN_EMBEDDING_SAMPLES / 2)
        .min(audio_len - MIN_EMBEDDING_SAMPLES);
    vec![vec![start..start + MIN_EMBEDDING_SAMPLES]]
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Frames from (speaker, probability) per frame; the rest at zero.
    fn frames(rows: &[&[(usize, f32)]]) -> Vec<u8> {
        let mut out = vec![0u8; rows.len() * SPEAKERS];
        for (t, row) in rows.iter().enumerate() {
            for &(speaker, p) in *row {
                out[t * SPEAKERS + speaker] = (p * 255.0).round() as u8;
            }
        }
        out
    }

    fn group(member: usize, voice: Option<Vec<f32>>) -> Group {
        Group {
            members: vec![member],
            voice,
            dropped: false,
        }
    }

    #[test]
    fn clean_speech_is_a_sure_lone_speaker_for_a_second() {
        let mut rows: Vec<&[(usize, f32)]> = Vec::new();
        rows.extend(std::iter::repeat_n(&[(0, 0.9)][..], 150));
        // Someone else half-heard: not clean.
        rows.extend(std::iter::repeat_n(&[(0, 0.9), (1, 0.4)][..], 20));
        // Too short alone.
        rows.extend(std::iter::repeat_n(&[(0, 0.9)][..], 50));
        rows.extend(std::iter::repeat_n(&[(0, 0.6)][..], 200));
        let probabilities = frames(&rows);
        assert_eq!(clean_frames(&probabilities, 0), vec![0..150]);
        assert!(clean_frames(&probabilities, 1).is_empty());
    }

    #[test]
    fn voice_pieces_pack_short_runs_and_spread_over_the_recording() {
        let audio_len = 4_000 * SAMPLE_RATE;
        // Two short runs share a piece; a long one is cut in ten seconds.
        let pieces = voice_pieces(&[0..300, 1_000..1_300, 5_000..7_500], audio_len, usize::MAX);
        assert_eq!(pieces.len(), 4);
        assert_eq!(pieces[0], vec![0..300 * HOP, 1_000 * HOP..1_300 * HOP]);
        assert_eq!(pieces[1], vec![5_000 * HOP..6_000 * HOP]);
        // An hour of clean speech keeps 30 pieces spread from start to end.
        let hour = voice_pieces(
            &[0..360_000, 360_000..360_000],
            3_700 * SAMPLE_RATE,
            300 * SAMPLE_RATE,
        );
        assert_eq!(hour.len(), 30);
        assert_eq!(hour[0][0].start, 0);
        assert!(hour[29][0].start > 3_000 * SAMPLE_RATE);
    }

    #[test]
    fn frames_go_to_the_likeliest_speaker_of_joined_groups() {
        let probabilities = frames(&[
            &[(0, 0.9)],
            &[(0, 0.4), (1, 0.45)],
            &[(1, 0.6), (2, 0.7)],
            &[(3, 0.8)],
        ]);
        let groups = vec![
            Group {
                members: vec![0, 2],
                voice: None,
                dropped: false,
            },
            group(1, None),
            group(3, None),
        ];
        assert_eq!(
            winners(&probabilities, &groups),
            vec![Some(0), None, Some(0), Some(2)]
        );
    }

    #[test]
    fn too_many_speakers_join_the_likest_voices_and_drop_voiceless_ones_first() {
        let probabilities = frames(&[&[(0, 0.9)], &[(1, 0.9)], &[(2, 0.9)], &[(3, 0.9)]]);
        let mut groups = vec![
            group(0, Some(vec![1.0, 0.0])),
            group(1, Some(vec![0.9, 0.1])),
            group(2, Some(vec![0.0, 1.0])),
            group(3, None),
        ];
        let weights = [10.0, 10.0, 10.0, 1.0, 0.0, 0.0, 0.0, 0.0];
        limit_speakers(&probabilities, &mut groups, &weights, 2);
        assert!(groups.iter().any(|g| g.members == vec![3] && g.dropped));
        let kept: Vec<&Vec<usize>> = groups
            .iter()
            .filter(|g| !g.dropped)
            .map(|g| &g.members)
            .collect();
        assert_eq!(kept, vec![&vec![0, 1], &vec![2]]);
    }

    #[test]
    fn a_voiceless_speaker_takes_their_longest_turns() {
        let turns = vec![
            Turn {
                start_ms: 0,
                end_ms: 600_000,
                speaker: 0,
            },
            Turn {
                start_ms: 600_000,
                end_ms: 600_100,
                speaker: 1,
            },
        ];
        let audio_len = 605 * SAMPLE_RATE;
        let pieces = turn_pieces(&turns, 0, audio_len);
        assert_eq!(pieces.len(), 12);
        // Too short to embed: the audio around it.
        let short = turn_pieces(&turns, 1, audio_len);
        assert_eq!(short.len(), 1);
        assert_eq!(short[0][0].len(), MIN_EMBEDDING_SAMPLES);
    }
}

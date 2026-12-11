//! A recording's audio, held as 16-bit floats: half the memory of 32-bit
//! ones, which matters for meetings of several hours (about 230 MB an hour
//! instead of 460). A float keeps its precision relative to the sample, so
//! quiet stretches keep their shape too: the diarization model reads the
//! logarithm of their energy, and 16-bit integer samples flatten it there
//! (on real meetings, words on the wrong speaker went from 9.3 to 9.7
//! percent with them, and stayed at 9.3 with 16-bit floats).

use half::f16;
use std::ops::Range;

pub struct Audio {
    samples: Vec<f16>,
}

impl Audio {
    pub fn from_f32(samples: impl IntoIterator<Item = f32>) -> Self {
        let mut audio = Self {
            samples: Vec::new(),
        };
        audio.extend(samples);
        audio
    }

    pub fn extend(&mut self, samples: impl IntoIterator<Item = f32>) {
        self.samples.extend(samples.into_iter().map(f16::from_f32));
    }

    pub fn len(&self) -> usize {
        self.samples.len()
    }

    pub fn at(&self, index: usize) -> f32 {
        self.samples[index].to_f32()
    }

    pub fn range(&self, range: Range<usize>) -> impl Iterator<Item = f32> + '_ {
        self.samples[range].iter().map(|sample| sample.to_f32())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_samples_to_a_part_in_two_thousand_down_to_very_quiet() {
        // Below 2^-14 the steps stay 2^-24: far under the model's floor.
        let samples = [0.0, 0.5, -0.25, 0.123_456, 1e-6, -3e-5, 1.5];
        let audio = Audio::from_f32(samples);
        assert_eq!(audio.len(), samples.len());
        for (index, sample) in samples.iter().enumerate() {
            let error = (audio.at(index) - sample).abs();
            let allowed = (sample.abs() / 2_048.0).max(2f32.powi(-25));
            assert!(error <= allowed, "{sample}: {error}");
        }
        assert_eq!(audio.range(1..3).collect::<Vec<_>>(), vec![0.5, -0.25]);
    }
}

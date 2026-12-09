//! Variational Bayes clustering of speaker embeddings (VBx, Landini et al.,
//! "Bayesian HMM clustering of x-vector sequences (VBx) in speaker
//! diarization", 2022), in the hidden-Markov-free form pyannote.audio uses.
//!
//! A fixed cosine cut on single-window embeddings decides the number of
//! voices: set it a little low and one voice falls apart into fragments, a
//! little high and two voices become one, and where the right cut lies moves
//! from recording to recording. VBx instead starts from a deliberate
//! over-split and lets a probabilistic model of voices (a PLDA, trained on
//! many speakers) decide which clusters are worth keeping: a cluster whose
//! members a neighbouring voice explains as well loses its weight and
//! vanishes. The PLDA belongs to the embedding model it was trained for.
//!
//! The PLDA comes as the two NumPy `.npz` files the VBx recipe ships:
//! `xvec_transform.npz` (`mean1`, `mean2`, `lda`) and `plda.npz` (`mu`,
//! `tr`, `psi`), read here directly.

use std::collections::HashMap;
use std::path::Path;

use crate::models::Result;

/// The PLDA files, in `--plda DIR` or next to the models.
pub const PLDA_FILES: [&str; 2] = ["xvec_transform.npz", "plda.npz"];

pub struct Plda {
    mean1: Vec<f64>,
    mean2: Vec<f64>,
    /// Rows of the input dimension, `lda_dim` columns.
    lda: Vec<f64>,
    input_dim: usize,
    lda_dim: usize,
    mu: Vec<f64>,
    /// Rows are the PLDA directions, most between-speaker variance first.
    tr: Vec<f64>,
    /// Between-speaker variance along each direction.
    pub phi: Vec<f64>,
}

#[derive(Clone, Copy, Debug)]
pub struct VbxOptions {
    /// Scales the acoustic evidence (pyannote community-1: 0.07).
    pub fa: f64,
    /// Scales the prior on speaker voices (community-1: 0.8).
    pub fb: f64,
    pub max_iters: usize,
}

impl Default for VbxOptions {
    fn default() -> Self {
        // Fa a little above community-1's 0.07: our windows step 2 s, not
        // 1 s, so each embedding is less redundant evidence. Chosen on real
        // meetings (in-room and remote): 0.07 to 0.1 keep one voice of a
        // four-hour meeting whole, and 0.12 already splits it.
        Self {
            fa: 0.1,
            fb: 0.8,
            max_iters: 20,
        }
    }
}

/// Fa for audio that came through a call (the computer's sound, a browser
/// tab). The call app's codec, gain control and noise suppression change how
/// one person sounds over a call, so each embedding is weaker evidence of a
/// new voice there than on a microphone, where people in one room share the
/// same microphone and need the full weight to stay apart. At 0.1 a remote
/// person on an 85-minute call came out as two speakers that took turns
/// mid-sentence; 0.07 keeps them whole and leaves the labelled remote tracks
/// of our meeting evaluation exactly as they were, while 0.05 already joins
/// two of three people on one of them.
pub const CALL_FA: f64 = 0.07;

type Array = (Vec<usize>, Vec<f64>);

/// The arrays of an `.npz` (a zip of `.npy` files, stored uncompressed as
/// `numpy.savez` writes them), by name without `.npy`.
fn read_npz(path: &Path) -> Result<HashMap<String, Array>> {
    let bytes = std::fs::read(path).map_err(|e| format!("reading {}: {e}", path.display()))?;
    let bad = |why: &str| format!("{}: {why}", path.display());
    let u16_at = |at: usize| -> Result<usize> {
        Ok(u16::from_le_bytes(
            bytes
                .get(at..at + 2)
                .ok_or_else(|| bad("truncated"))?
                .try_into()
                .unwrap(),
        ) as usize)
    };
    let u32_at = |at: usize| -> Result<usize> {
        Ok(u32::from_le_bytes(
            bytes
                .get(at..at + 4)
                .ok_or_else(|| bad("truncated"))?
                .try_into()
                .unwrap(),
        ) as usize)
    };
    let mut arrays = HashMap::new();
    let mut at = 0;
    // Local file headers, until the central directory begins.
    while u32_at(at)? == 0x0403_4b50 {
        let flags = u16_at(at + 6)?;
        let method = u16_at(at + 8)?;
        let size = u32_at(at + 18)?;
        let name_len = u16_at(at + 26)?;
        let extra_len = u16_at(at + 28)?;
        if method != 0 || flags & 0x08 != 0 {
            return Err(bad("only uncompressed .npz files are read"));
        }
        let name = std::str::from_utf8(
            bytes
                .get(at + 30..at + 30 + name_len)
                .ok_or_else(|| bad("truncated"))?,
        )
        .map_err(|_| bad("a member name is not UTF-8"))?;
        let start = at + 30 + name_len + extra_len;
        let data = bytes
            .get(start..start + size)
            .ok_or_else(|| bad("truncated"))?;
        let array = parse_npy(data).ok_or_else(|| bad(&format!("{name} is not a float array")))?;
        arrays.insert(name.trim_end_matches(".npy").to_string(), array);
        at = start + size;
    }
    Ok(arrays)
}

/// One `.npy` array of little-endian floats in C order, as f64.
fn parse_npy(bytes: &[u8]) -> Option<Array> {
    if bytes.len() < 10 || &bytes[..6] != b"\x93NUMPY" {
        return None;
    }
    let (header_len, start) = match bytes[6] {
        1 => (u16::from_le_bytes([bytes[8], bytes[9]]) as usize, 10),
        _ => (
            u32::from_le_bytes(bytes.get(8..12)?.try_into().unwrap()) as usize,
            12,
        ),
    };
    let header = std::str::from_utf8(bytes.get(start..start + header_len)?).ok()?;
    if header.contains("'fortran_order': True") {
        return None;
    }
    let width = if header.contains("'<f8'") {
        8
    } else if header.contains("'<f4'") {
        4
    } else {
        return None;
    };
    let shape_text = header.split("'shape': (").nth(1)?.split(')').next()?;
    let shape: Vec<usize> = shape_text
        .split(',')
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .map(|part| part.parse().ok())
        .collect::<Option<_>>()?;
    let count: usize = shape.iter().product();
    let body = bytes.get(start + header_len..)?;
    if body.len() != count * width {
        return None;
    }
    let values = body
        .chunks_exact(width)
        .map(|b| {
            if width == 8 {
                f64::from_le_bytes(b.try_into().unwrap())
            } else {
                f64::from(f32::from_le_bytes(b.try_into().unwrap()))
            }
        })
        .collect();
    Some((shape, values))
}

/// Square matrices below are row-major `n * n` vectors.
fn inverse(matrix: &[f64], n: usize) -> Result<Vec<f64>> {
    let mut a = matrix.to_vec();
    let mut inv = vec![0.0; n * n];
    for i in 0..n {
        inv[i * n + i] = 1.0;
    }
    for col in 0..n {
        let pivot = (col..n)
            .max_by(|&x, &y| a[x * n + col].abs().total_cmp(&a[y * n + col].abs()))
            .unwrap();
        if a[pivot * n + col].abs() < 1e-300 {
            return Err("the PLDA matrix is singular".into());
        }
        for k in 0..n {
            a.swap(col * n + k, pivot * n + k);
            inv.swap(col * n + k, pivot * n + k);
        }
        let scale = 1.0 / a[col * n + col];
        for k in 0..n {
            a[col * n + k] *= scale;
            inv[col * n + k] *= scale;
        }
        for row in 0..n {
            let factor = a[row * n + col];
            if row == col || factor == 0.0 {
                continue;
            }
            for k in 0..n {
                a[row * n + k] -= factor * a[col * n + k];
                inv[row * n + k] -= factor * inv[col * n + k];
            }
        }
    }
    Ok(inv)
}

/// Eigenvalues and eigenvectors (columns) of a symmetric matrix, by cyclic
/// Jacobi rotations.
fn symmetric_eigen(matrix: &[f64], n: usize) -> (Vec<f64>, Vec<f64>) {
    let mut a = matrix.to_vec();
    let mut v = vec![0.0; n * n];
    for i in 0..n {
        v[i * n + i] = 1.0;
    }
    for _ in 0..100 {
        let off: f64 = (0..n)
            .flat_map(|i| (0..n).filter(move |&j| j != i).map(move |j| (i, j)))
            .map(|(i, j)| a[i * n + j] * a[i * n + j])
            .sum();
        let diag: f64 = (0..n).map(|i| a[i * n + i] * a[i * n + i]).sum();
        if off <= 1e-24 * diag.max(1e-300) {
            break;
        }
        for p in 0..n {
            for q in p + 1..n {
                let apq = a[p * n + q];
                if apq.abs() < 1e-300 {
                    continue;
                }
                let theta = (a[q * n + q] - a[p * n + p]) / (2.0 * apq);
                let t = theta.signum() / (theta.abs() + (theta * theta + 1.0).sqrt());
                let t = if theta == 0.0 { 1.0 } else { t };
                let c = 1.0 / (t * t + 1.0).sqrt();
                let s = t * c;
                for k in 0..n {
                    let (akp, akq) = (a[k * n + p], a[k * n + q]);
                    a[k * n + p] = c * akp - s * akq;
                    a[k * n + q] = s * akp + c * akq;
                }
                for k in 0..n {
                    let (apk, aqk) = (a[p * n + k], a[q * n + k]);
                    a[p * n + k] = c * apk - s * aqk;
                    a[q * n + k] = s * apk + c * aqk;
                }
                for k in 0..n {
                    let (vkp, vkq) = (v[k * n + p], v[k * n + q]);
                    v[k * n + p] = c * vkp - s * vkq;
                    v[k * n + q] = s * vkp + c * vkq;
                }
            }
        }
    }
    ((0..n).map(|i| a[i * n + i]).collect(), v)
}

/// Lower-triangular `l` with `l * lᵀ = matrix`.
fn cholesky(matrix: &[f64], n: usize) -> Result<Vec<f64>> {
    let mut l = vec![0.0; n * n];
    for i in 0..n {
        for j in 0..=i {
            let sum: f64 = (0..j).map(|k| l[i * n + k] * l[j * n + k]).sum();
            if i == j {
                let value = matrix[i * n + i] - sum;
                if value <= 0.0 {
                    return Err("the PLDA within-speaker covariance is not positive".into());
                }
                l[i * n + i] = value.sqrt();
            } else {
                l[i * n + j] = (matrix[i * n + j] - sum) / l[j * n + j];
            }
        }
    }
    Ok(l)
}

/// Solves `l * x = b` for every column of `b` (`l` lower-triangular).
fn solve_lower(l: &[f64], b: &[f64], n: usize) -> Vec<f64> {
    let mut x = vec![0.0; n * n];
    for col in 0..n {
        for i in 0..n {
            let sum: f64 = (0..i).map(|k| l[i * n + k] * x[k * n + col]).sum();
            x[i * n + col] = (b[i * n + col] - sum) / l[i * n + i];
        }
    }
    x
}

/// Solves `lᵀ * x = b` for every column of `b`.
fn solve_upper_transposed(l: &[f64], b: &[f64], n: usize) -> Vec<f64> {
    let mut x = vec![0.0; n * n];
    for col in 0..n {
        for i in (0..n).rev() {
            let sum: f64 = (i + 1..n).map(|k| l[k * n + i] * x[k * n + col]).sum();
            x[i * n + col] = (b[i * n + col] - sum) / l[i * n + i];
        }
    }
    x
}

fn transpose(matrix: &[f64], n: usize) -> Vec<f64> {
    let mut out = vec![0.0; n * n];
    for i in 0..n {
        for j in 0..n {
            out[j * n + i] = matrix[i * n + j];
        }
    }
    out
}

fn l2_normalized(mut vector: Vec<f64>) -> Vec<f64> {
    let norm = vector.iter().map(|v| v * v).sum::<f64>().sqrt();
    if norm > 0.0 {
        vector.iter_mut().for_each(|v| *v /= norm);
    }
    vector
}

impl Plda {
    /// A PLDA that leaves `dim`-dimensional embeddings as they are, apart
    /// from the unit-length scaling, with `phi` between-speaker variance.
    #[cfg(test)]
    pub fn identity(dim: usize, phi: f64) -> Self {
        let mut eye = vec![0.0; dim * dim];
        for i in 0..dim {
            eye[i * dim + i] = 1.0;
        }
        Self {
            mean1: vec![0.0; dim],
            mean2: vec![0.0; dim],
            lda: eye.clone(),
            input_dim: dim,
            lda_dim: dim,
            mu: vec![0.0; dim],
            tr: eye,
            phi: vec![phi; dim],
        }
    }

    pub fn load(dir: &Path) -> Result<Self> {
        let mut arrays = read_npz(&dir.join("xvec_transform.npz"))?;
        arrays.extend(read_npz(&dir.join("plda.npz"))?);
        let mut take = |name: &str| {
            arrays
                .remove(name)
                .ok_or_else(|| format!("the PLDA has no {name}"))
        };
        let (_, mean1) = take("mean1")?;
        let (_, mean2) = take("mean2")?;
        let (lda_shape, lda) = take("lda")?;
        let (_, mu) = take("mu")?;
        let (tr_shape, tr) = take("tr")?;
        let (_, psi) = take("psi")?;
        let [input_dim, lda_dim] = lda_shape[..] else {
            return Err("the PLDA's lda is not a matrix".into());
        };
        let n = tr_shape.first().copied().unwrap_or(0);
        if mean1.len() != input_dim
            || mean2.len() != lda_dim
            || mu.len() != n
            || tr.len() != n * n
            || psi.len() != n
            || n < lda_dim
        {
            return Err("the PLDA's arrays don't fit together".into());
        }
        // Re-diagonalize as the VBx recipe does: the directions in which the
        // between-speaker covariance is largest relative to the within, by
        // the generalized eigenproblem B v = λ W v, largest first.
        let within = inverse(
            &{
                let mut m = vec![0.0; n * n];
                for i in 0..n {
                    for k in 0..n {
                        m[i * n + k] = (0..n).map(|j| tr[j * n + i] * tr[j * n + k]).sum();
                    }
                }
                m
            },
            n,
        )?;
        let between = inverse(
            &{
                let mut m = vec![0.0; n * n];
                for i in 0..n {
                    for k in 0..n {
                        m[i * n + k] = (0..n).map(|j| tr[j * n + i] * tr[j * n + k] / psi[j]).sum();
                    }
                }
                m
            },
            n,
        )?;
        let l = cholesky(&within, n)?;
        let half = solve_lower(&l, &between, n);
        let reduced = solve_lower(&l, &transpose(&half, n), n);
        let symmetric: Vec<f64> = (0..n * n)
            .map(|index| {
                let (i, j) = (index / n, index % n);
                0.5 * (reduced[i * n + j] + reduced[j * n + i])
            })
            .collect();
        let (values, vectors) = symmetric_eigen(&symmetric, n);
        let directions = solve_upper_transposed(&l, &vectors, n);
        let mut order: Vec<usize> = (0..n).collect();
        order.sort_by(|&a, &b| values[b].total_cmp(&values[a]));
        let mut new_tr = vec![0.0; n * n];
        for (row, &k) in order.iter().enumerate() {
            for i in 0..n {
                new_tr[row * n + i] = directions[i * n + k];
            }
        }
        let phi = order.iter().take(lda_dim).map(|&k| values[k]).collect();
        Ok(Self {
            mean1,
            mean2,
            lda,
            input_dim,
            lda_dim,
            mu,
            tr: new_tr,
            phi,
        })
    }

    pub fn input_dim(&self) -> usize {
        self.input_dim
    }

    /// An embedding, as the embedding model gave it (not unit length), in
    /// the PLDA's space: centred, scaled to length √(input dimension) as the
    /// PLDA was trained, reduced by LDA, centred and scaled again, then
    /// turned onto the PLDA's directions.
    pub fn project(&self, embedding: &[f32]) -> Vec<f64> {
        let input_scale = (self.input_dim as f64).sqrt();
        let centred = l2_normalized(
            embedding
                .iter()
                .zip(&self.mean1)
                .map(|(value, mean)| f64::from(*value) - mean)
                .collect(),
        )
        .into_iter()
        .map(|v| v * input_scale)
        .collect::<Vec<f64>>();
        let reduced: Vec<f64> = (0..self.lda_dim)
            .map(|k| {
                (0..self.input_dim)
                    .map(|i| self.lda[i * self.lda_dim + k] * centred[i])
                    .sum::<f64>()
                    - self.mean2[k]
            })
            .collect();
        let scale = (self.lda_dim as f64).sqrt();
        let x: Vec<f64> = l2_normalized(reduced)
            .into_iter()
            .map(|v| v * scale)
            .collect();
        let n = self.mu.len();
        (0..self.lda_dim)
            .map(|row| {
                (0..n)
                    .map(|k| (x[k] - self.mu[k]) * self.tr[row * n + k])
                    .sum()
            })
            .collect()
    }
}

/// Each embedding's responsibility per cluster after VBx, and each
/// cluster's weight, starting from `initial` cluster ids (0..k).
pub fn cluster(
    features: &[Vec<f64>],
    phi: &[f64],
    initial: &[usize],
    options: &VbxOptions,
) -> (Vec<Vec<f64>>, Vec<f64>) {
    let speakers = initial.iter().copied().max().map_or(0, |max| max + 1);
    let frames = features.len();
    if speakers == 0 || frames == 0 {
        return (Vec::new(), Vec::new());
    }
    let dim = phi.len();
    // A softened one-hot start, as pyannote does.
    const SMOOTHING: f64 = 7.0;
    let hot = SMOOTHING.exp();
    let denominator = hot + (speakers - 1) as f64;
    let mut gamma: Vec<Vec<f64>> = initial
        .iter()
        .map(|&label| {
            (0..speakers)
                .map(|s| if s == label { hot } else { 1.0 } / denominator)
                .collect()
        })
        .collect();
    let mut pi = vec![1.0 / speakers as f64; speakers];
    let log_two_pi = (2.0 * std::f64::consts::PI).ln();
    let g: Vec<f64> = features
        .iter()
        .map(|x| -0.5 * (x.iter().map(|v| v * v).sum::<f64>() + dim as f64 * log_two_pi))
        .collect();
    let root: Vec<f64> = phi.iter().map(|v| v.sqrt()).collect();
    let rho: Vec<Vec<f64>> = features
        .iter()
        .map(|x| x.iter().zip(&root).map(|(a, b)| a * b).collect())
        .collect();
    let ratio = options.fa / options.fb;
    let mut previous: Option<f64> = None;
    for _ in 0..options.max_iters {
        let counts: Vec<f64> = (0..speakers)
            .map(|s| gamma.iter().map(|row| row[s]).sum())
            .collect();
        let inv_l: Vec<Vec<f64>> = counts
            .iter()
            .map(|n| phi.iter().map(|p| 1.0 / (1.0 + ratio * n * p)).collect())
            .collect();
        let alpha: Vec<Vec<f64>> = (0..speakers)
            .map(|s| {
                (0..dim)
                    .map(|d| {
                        ratio
                            * inv_l[s][d]
                            * gamma
                                .iter()
                                .zip(&rho)
                                .map(|(row, r)| row[s] * r[d])
                                .sum::<f64>()
                    })
                    .collect()
            })
            .collect();
        let constant: Vec<f64> = (0..speakers)
            .map(|s| {
                -0.5 * (0..dim)
                    .map(|d| (inv_l[s][d] + alpha[s][d] * alpha[s][d]) * phi[d])
                    .sum::<f64>()
            })
            .collect();
        let log_pi: Vec<f64> = pi.iter().map(|p| (p + 1e-8).ln()).collect();
        let mut log_px_total = 0.0;
        for t in 0..frames {
            let scores: Vec<f64> = (0..speakers)
                .map(|s| {
                    let dot: f64 = rho[t].iter().zip(&alpha[s]).map(|(a, b)| a * b).sum();
                    options.fa * (dot + constant[s] + g[t]) + log_pi[s]
                })
                .collect();
            let max = scores.iter().copied().fold(f64::NEG_INFINITY, f64::max);
            let log_px = max + scores.iter().map(|v| (v - max).exp()).sum::<f64>().ln();
            log_px_total += log_px;
            for s in 0..speakers {
                gamma[t][s] = (scores[s] - log_px).exp();
            }
        }
        let total: f64 = (0..speakers)
            .map(|s| gamma.iter().map(|row| row[s]).sum::<f64>())
            .sum();
        pi = (0..speakers)
            .map(|s| gamma.iter().map(|row| row[s]).sum::<f64>() / total)
            .collect();
        let elbo = log_px_total
            + options.fb
                * 0.5
                * (0..speakers)
                    .flat_map(|s| (0..dim).map(move |d| (s, d)))
                    .map(|(s, d)| inv_l[s][d].ln() - inv_l[s][d] - alpha[s][d] * alpha[s][d] + 1.0)
                    .sum::<f64>();
        if previous.is_some_and(|before| elbo - before < 1e-6) {
            break;
        }
        previous = Some(elbo);
    }
    (gamma, pi)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn npy(shape: &[usize], values: &[f32]) -> Vec<u8> {
        let dims: Vec<String> = shape.iter().map(usize::to_string).collect();
        let shape_text = if dims.len() == 1 {
            format!("{},", dims[0])
        } else {
            dims.join(", ")
        };
        let mut header =
            format!("{{'descr': '<f4', 'fortran_order': False, 'shape': ({shape_text}), }}");
        while (10 + header.len() + 1) % 64 != 0 {
            header.push(' ');
        }
        header.push('\n');
        let mut out = b"\x93NUMPY\x01\x00".to_vec();
        out.extend_from_slice(&(header.len() as u16).to_le_bytes());
        out.extend_from_slice(header.as_bytes());
        for value in values {
            out.extend_from_slice(&value.to_le_bytes());
        }
        out
    }

    #[test]
    fn reads_the_arrays_of_a_stored_npz() {
        let mut zip = Vec::new();
        for (name, data) in [
            ("a.npy", npy(&[3], &[1.0, 2.5, -3.0])),
            ("b.npy", npy(&[2, 2], &[1.0, 2.0, 3.0, 4.0])),
        ] {
            zip.extend_from_slice(&0x0403_4b50u32.to_le_bytes());
            zip.extend_from_slice(&[20, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
            zip.extend_from_slice(&(data.len() as u32).to_le_bytes());
            zip.extend_from_slice(&(data.len() as u32).to_le_bytes());
            zip.extend_from_slice(&(name.len() as u16).to_le_bytes());
            zip.extend_from_slice(&0u16.to_le_bytes());
            zip.extend_from_slice(name.as_bytes());
            zip.extend_from_slice(&data);
        }
        // The central directory follows; reading stops at its signature.
        zip.extend_from_slice(&0x0201_4b50u32.to_le_bytes());
        let dir = std::env::temp_dir().join(format!("og-npz-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("t.npz");
        std::fs::write(&path, &zip).unwrap();
        let arrays = read_npz(&path).unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
        assert_eq!(arrays["a"], (vec![3], vec![1.0, 2.5, -3.0]));
        assert_eq!(arrays["b"], (vec![2, 2], vec![1.0, 2.0, 3.0, 4.0]));
    }

    #[test]
    fn generalized_eigen_pieces_invert_each_other() {
        let n = 3;
        let m = vec![4.0, 1.0, 0.5, 1.0, 3.0, 0.2, 0.5, 0.2, 2.0];
        let inv = inverse(&m, n).unwrap();
        for i in 0..n {
            for j in 0..n {
                let v: f64 = (0..n).map(|k| m[i * n + k] * inv[k * n + j]).sum();
                assert!((v - f64::from(u8::from(i == j))).abs() < 1e-9);
            }
        }
        let (values, vectors) = symmetric_eigen(&m, n);
        for k in 0..n {
            for i in 0..n {
                let mv: f64 = (0..n).map(|j| m[i * n + j] * vectors[j * n + k]).sum();
                assert!((mv - values[k] * vectors[i * n + k]).abs() < 1e-9);
            }
        }
        let l = cholesky(&m, n).unwrap();
        for i in 0..n {
            for j in 0..n {
                let v: f64 = (0..n).map(|k| l[i * n + k] * l[j * n + k]).sum();
                assert!((v - m[i * n + j]).abs() < 1e-9);
            }
        }
    }

    #[test]
    fn projection_follows_the_upstream_transform() {
        // pyannote's vbx_setup, written out for a 4 → 2 dimensional PLDA:
        //   x = sqrt(4) * unit(e - mean1)
        //   y = sqrt(2) * unit(lda^T x - mean2)
        //   out = tr (y - mu)
        let plda = Plda {
            mean1: vec![0.1, -0.2, 0.05, 0.3],
            mean2: vec![0.4, -0.1],
            lda: vec![0.5, -0.2, 0.1, 0.7, -0.3, 0.4, 0.8, 0.1],
            input_dim: 4,
            lda_dim: 2,
            mu: vec![0.05, -0.02],
            tr: vec![0.9, 0.3, -0.2, 1.1],
            phi: vec![2.0, 0.5],
        };
        let embedding = [1.0f32, 0.5, -0.25, 2.0];
        let centred: Vec<f64> = embedding
            .iter()
            .zip(&plda.mean1)
            .map(|(e, m)| f64::from(*e) - m)
            .collect();
        let length = centred.iter().map(|v| v * v).sum::<f64>().sqrt();
        let x: Vec<f64> = centred.iter().map(|v| 2.0 * v / length).collect();
        let y: Vec<f64> = (0..2)
            .map(|k| (0..4).map(|i| plda.lda[i * 2 + k] * x[i]).sum::<f64>() - plda.mean2[k])
            .collect();
        let length = y.iter().map(|v| v * v).sum::<f64>().sqrt();
        let y: Vec<f64> = y.iter().map(|v| 2f64.sqrt() * v / length).collect();
        let expected: Vec<f64> = (0..2)
            .map(|row| {
                (0..2)
                    .map(|k| (y[k] - plda.mu[k]) * plda.tr[row * 2 + k])
                    .sum()
            })
            .collect();
        let got = plda.project(&embedding);
        for (g, e) in got.iter().zip(&expected) {
            assert!((g - e).abs() < 1e-6, "{got:?} != {expected:?}");
        }
    }

    #[test]
    fn vbx_folds_a_split_off_fragment_back_and_keeps_two_voices() {
        // Two voices in a 32-dimensional PLDA space with unit within-voice
        // noise. The start splits a fragment off the first voice; VBx gives
        // its members back, so only two clusters keep any embedding.
        let dim = 32;
        let phi = vec![5.0; dim];
        let mut seed = 12_345u64;
        let mut noise = || {
            seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1);
            ((seed >> 11) as f64 / (1u64 << 53) as f64 - 0.5) * 2.0 * 3f64.sqrt()
        };
        let mut features = Vec::new();
        let mut initial = Vec::new();
        for (voice, count) in [(1.5, 200), (-1.5, 200)] {
            for i in 0..count {
                features.push((0..dim).map(|_| voice + noise()).collect::<Vec<f64>>());
                initial.push(match (voice > 0.0, i < 150) {
                    (true, true) => 0,
                    (true, false) => 1,
                    (false, _) => 2,
                });
            }
        }
        let (gamma, _) = cluster(&features, &phi, &initial, &VbxOptions::default());
        let best = |row: &Vec<f64>| {
            (0..row.len())
                .max_by(|&a, &b| row[a].total_cmp(&row[b]))
                .unwrap()
        };
        let labels: Vec<usize> = gamma.iter().map(best).collect();
        assert!(
            labels[..200].iter().all(|&label| label == labels[0]),
            "{labels:?}"
        );
        assert!(
            labels[200..].iter().all(|&label| label == labels[200]),
            "{labels:?}"
        );
        assert_ne!(labels[0], labels[200]);
    }
}

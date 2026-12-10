//! Monte Carlo draws that give the same numbers as src/methane/montecarlo.ts (R1, FR-MET-07, SAD
//! decision D-36), operation for operation: 32-bit integer operations, IEEE 754 double arithmetic,
//! which Rust performs exactly as JavaScript does (it never fuses a multiply and an add), and the
//! logarithm and exponential of geodesy.rs, which exact.ts computes in the same operations. The
//! shared vectors in src/methane/__fixtures__ hold both engines to it.
//!
//! The generator is xoshiro128** (D. Blackman and S. Vigna, 2018); a stream is seeded from the
//! settings' 32-bit seed and a key, such as a site's name. Normal draws come from Marsaglia's polar
//! method; a lognormal draw keeps its mean; percentiles interpolate between the sorted draws
//! (type 7).

use crate::geodesy::{exp, log, log1p};

const GOLDEN: u32 = 0x9e37_79b9;
const TWO_32: f64 = 4_294_967_296.0;
/// How many outputs a new stream discards, so that its first draws owe nothing to the seeding.
const WARM_UP: usize = 8;
/// The most choices `below` makes; montecarlo.ts makes them exactly up to this many.
pub const MAX_CHOICES: usize = 1 << 21;

/// Murmur3's 32-bit finaliser: a bijection that spreads every input bit over the output.
fn fmix32(mut h: u32) -> u32 {
    h ^= h >> 16;
    h = h.wrapping_mul(0x85eb_ca6b);
    h ^= h >> 13;
    h = h.wrapping_mul(0xc2b2_ae35);
    h ^= h >> 16;
    h
}

/// FNV-1a over a text's UTF-16 code units, from a given basis.
fn fnv1a(text: &str, basis: u32) -> u32 {
    let mut h = basis;
    for c in text.encode_utf16() {
        h ^= u32::from(c);
        h = h.wrapping_mul(0x0100_0193);
    }
    h
}

/// The spread of a lognormal draw: σ and σ²/2.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Spread {
    pub sigma: f64,
    pub half: f64,
}

/// The spread of a rate whose uncertainty is plus or minus `u` percent at 95% confidence, u ≥ 0:
/// its standard deviation is u/196 of its mean. No uncertainty is no spread.
pub fn spread_of(u: f64) -> Spread {
    let cv = u / 196.0;
    let s2 = log1p(cv * cv);
    Spread {
        sigma: s2.sqrt(),
        half: s2 / 2.0,
    }
}

/// A stream of draws.
pub struct Draws {
    s: [u32; 4],
    /// The second normal draw of the last accepted pair, until it is used.
    spare: Option<f64>,
}

impl Draws {
    /// The stream of a 32-bit seed and a key.
    pub fn new(seed: u32, key: &str) -> Draws {
        let a = fnv1a(key, 0x811c_9dc5);
        let b = fnv1a(key, GOLDEN);
        let mut s = [
            fmix32(seed.wrapping_add(GOLDEN) ^ a),
            fmix32(seed.wrapping_add(GOLDEN.wrapping_mul(2)) ^ b),
            fmix32(seed.wrapping_add(GOLDEN.wrapping_mul(3)) ^ fmix32(a)),
            fmix32(seed.wrapping_add(GOLDEN.wrapping_mul(4)) ^ fmix32(b)),
        ];
        if s == [0; 4] {
            s[0] = GOLDEN;
        }
        let mut d = Draws { s, spare: None };
        for _ in 0..WARM_UP {
            d.next_u32();
        }
        d
    }

    /// A stream from a raw state, which must not be all zero; for checking the generator.
    #[cfg(test)]
    pub fn from_state(s: [u32; 4]) -> Draws {
        Draws { s, spare: None }
    }

    /// The next 32-bit output.
    pub fn next_u32(&mut self) -> u32 {
        let s = &mut self.s;
        let result = s[1].wrapping_mul(5).rotate_left(7).wrapping_mul(9);
        let t = s[1] << 9;
        s[2] ^= s[0];
        s[3] ^= s[1];
        s[1] ^= s[2];
        s[0] ^= s[3];
        s[2] ^= t;
        s[3] = s[3].rotate_left(11);
        result
    }

    /// A uniform draw strictly between 0 and 1: (x + 1/2) / 2^32, exactly.
    pub fn uniform(&mut self) -> f64 {
        (f64::from(self.next_u32()) + 0.5) / TWO_32
    }

    /// A whole number from 0 to n - 1, each as likely, for 1 ≤ n ≤ MAX_CHOICES.
    pub fn below(&mut self, n: usize) -> usize {
        assert!((1..=MAX_CHOICES).contains(&n), "n is out of range");
        ((u64::from(self.next_u32()) * n as u64) >> 32) as usize
    }

    /// A standard normal draw (Marsaglia's polar method).
    pub fn normal(&mut self) -> f64 {
        if let Some(z) = self.spare.take() {
            return z;
        }
        loop {
            let u = 2.0 * self.uniform() - 1.0;
            let v = 2.0 * self.uniform() - 1.0;
            let s = u * u + v * v;
            if s < 1.0 && s > 0.0 {
                let f = ((-2.0 * log(s)) / s).sqrt();
                self.spare = Some(v * f);
                return u * f;
            }
        }
    }

    /// A lognormal draw of mean `mean` and spread `spread`; no spread is the mean, with no draw.
    pub fn lognormal(&mut self, mean: f64, spread: Spread) -> f64 {
        if spread.sigma == 0.0 {
            return mean;
        }
        mean * exp(spread.sigma * self.normal() - spread.half)
    }
}

/// The p-quantile, 0 ≤ p ≤ 1, of draws sorted in ascending order (type 7); NaN for none.
pub fn percentile(sorted: &[f64], p: f64) -> f64 {
    let n = sorted.len();
    if n == 0 {
        return f64::NAN;
    }
    let h = (n - 1) as f64 * p;
    let lo = h.floor();
    let i = lo as usize;
    let hi = (i + 1).min(n - 1);
    let a = sorted[i];
    a + (h - lo) * (sorted[hi] - a)
}

/// The 95% range of draws: their 2.5 and 97.5 percentiles. Sorts the draws in place, as a
/// Float64Array sorts: in numeric order, -0 before +0, and a NaN of either sign last.
pub fn range95(draws: &mut [f64]) -> (f64, f64) {
    draws.sort_by(|a, b| match (a.is_nan(), b.is_nan()) {
        (false, false) => a.total_cmp(b),
        (a, b) => a.cmp(&b),
    });
    (percentile(draws, 0.025), percentile(draws, 0.975))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    const VECTORS: &str = include_str!("../../../src/methane/__fixtures__/montecarlo-vectors.json");

    fn from_bits(hex: &str) -> f64 {
        f64::from_bits(u64::from_str_radix(hex, 16).unwrap())
    }

    fn bits(x: f64) -> String {
        format!("{:016x}", x.to_bits())
    }

    fn texts(v: &Value) -> Vec<String> {
        v.as_array()
            .unwrap()
            .iter()
            .map(|x| x.as_str().unwrap().to_string())
            .collect()
    }

    fn numbers(v: &Value) -> Vec<u64> {
        v.as_array()
            .unwrap()
            .iter()
            .map(|x| x.as_u64().unwrap())
            .collect()
    }

    /// The reference implementation's first outputs from the state 1, 2, 3, 4.
    #[test]
    fn the_generator_is_xoshiro128_starstar() {
        let mut d = Draws::from_state([1, 2, 3, 4]);
        let got: Vec<u32> = (0..10).map(|_| d.next_u32()).collect();
        assert_eq!(
            got,
            [
                11520, 0, 5927040, 70819200, 2031721883, 1637235492, 1287239034, 3734860849,
                3729100597, 4258142804
            ]
        );
    }

    /// Every vector the TypeScript code is held to, bit for bit.
    #[test]
    fn gives_the_draws_the_typescript_code_gives() {
        let v: Value = serde_json::from_str(VECTORS).unwrap();
        let mut checked = 0;
        for st in v["streams"].as_array().unwrap() {
            let seed = st["seed"].as_u64().unwrap() as u32;
            let key = st["key"].as_str().unwrap();
            let mut d = Draws::new(seed, key);
            let outputs: Vec<u64> = (0..6).map(|_| u64::from(d.next_u32())).collect();
            assert_eq!(
                outputs,
                numbers(&st["outputs"]),
                "outputs of {seed} {key:?}"
            );
            let uniforms: Vec<String> = (0..4).map(|_| bits(d.uniform())).collect();
            assert_eq!(
                uniforms,
                texts(&st["uniforms"]),
                "uniforms of {seed} {key:?}"
            );
            let normals: Vec<String> = (0..7).map(|_| bits(d.normal())).collect();
            assert_eq!(normals, texts(&st["normals"]), "normals of {seed} {key:?}");
            let choices: Vec<u64> = [1, 2, 7, 1000, MAX_CHOICES]
                .iter()
                .map(|&n| d.below(n) as u64)
                .collect();
            assert_eq!(
                choices,
                numbers(&st["choices"]),
                "choices of {seed} {key:?}"
            );
            let lognormals: Vec<String> = v["lognormals"]
                .as_array()
                .unwrap()
                .iter()
                .map(|c| {
                    let mean = from_bits(c[0].as_str().unwrap());
                    let u = from_bits(c[1].as_str().unwrap());
                    bits(d.lognormal(mean, spread_of(u)))
                })
                .collect();
            assert_eq!(
                lognormals,
                texts(&st["lognormals"]),
                "lognormals of {seed} {key:?}"
            );
            checked += 1;
        }
        for c in v["spreads"].as_array().unwrap() {
            let s = spread_of(from_bits(c[0].as_str().unwrap()));
            assert_eq!(bits(s.sigma), c[1].as_str().unwrap());
            assert_eq!(bits(s.half), c[2].as_str().unwrap());
            checked += 1;
        }
        for c in v["percentiles"].as_array().unwrap() {
            let sorted: Vec<f64> = texts(&c["sorted"]).iter().map(|h| from_bits(h)).collect();
            for (p, want) in texts(&c["p"]).iter().zip(texts(&c["values"])) {
                assert_eq!(bits(percentile(&sorted, from_bits(p))), want);
                checked += 1;
            }
        }
        let dg = &v["digest"];
        let mut d = Draws::new(
            dg["seed"].as_u64().unwrap() as u32,
            dg["key"].as_str().unwrap(),
        );
        let spread = spread_of(from_bits(dg["uncertainty"].as_str().unwrap()));
        let mean = from_bits(dg["mean"].as_str().unwrap());
        let mut xs: Vec<f64> = (0..dg["count"].as_u64().unwrap())
            .map(|_| d.lognormal(mean, spread))
            .collect();
        let mut bytes = Vec::with_capacity(xs.len() * 8);
        for x in &xs {
            bytes.extend_from_slice(&x.to_le_bytes());
        }
        assert_eq!(
            crate::canonical::sha256_hex(&bytes),
            dg["sha256"].as_str().unwrap()
        );
        let total = xs.iter().fold(0.0, |s, x| s + x);
        assert_eq!(
            bits(total / xs.len() as f64),
            dg["mean of draws"].as_str().unwrap()
        );
        let (low, high) = range95(&mut xs);
        assert_eq!(
            [bits(low), bits(high)],
            [
                dg["low"].as_str().unwrap().to_string(),
                dg["high"].as_str().unwrap().to_string()
            ]
        );
        assert!(checked > 40);
    }

    #[test]
    fn no_spread_is_the_mean_and_takes_no_draw() {
        let (mut a, mut b) = (Draws::new(7, "North"), Draws::new(7, "North"));
        assert_eq!(a.lognormal(5.0, spread_of(0.0)), 5.0);
        assert_eq!(a.next_u32(), b.next_u32());
        assert_eq!(
            spread_of(0.0),
            Spread {
                sigma: 0.0,
                half: 0.0
            }
        );
    }

    #[test]
    fn percentiles_interpolate_between_sorted_draws() {
        assert!(percentile(&[], 0.5).is_nan());
        assert_eq!(percentile(&[3.0], 0.975), 3.0);
        assert_eq!(percentile(&[1.0, 2.0, 3.0, 4.0], 0.5), 2.5);
        assert_eq!(percentile(&[1.0, 2.0, 3.0, 4.0], 0.0), 1.0);
        assert_eq!(percentile(&[1.0, 2.0, 3.0, 4.0], 1.0), 4.0);
        let mut xs = [4.0, 1.0, 3.0, 2.0];
        assert_eq!(
            range95(&mut xs),
            (1.0 + 3.0 * 0.025, 3.0 + (3.0 * 0.975 - 2.0))
        );
        assert_eq!(xs, [1.0, 2.0, 3.0, 4.0]);
    }
}

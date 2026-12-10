// MOGPIT scoring engine — pure math, no DOM. Shared by the browser app and the unit tests.
//
// Pipeline per video frame:
//   1. Landmarks (MediaPipe Face Landmarker, normalised) -> pixel-space 3D points.
//   2. Fit the facial symmetry plane from 220 bilateral mirror pairs; build an orthonormal
//      head frame (x = across the face, y = up the face, z = out of the face).
//   3. Re-express every point in that frame ("frontalise"), which removes head yaw/pitch/roll,
//      camera distance and translation from every measurement.
//   4. Compute 10 scale-free geometric metrics, each scored 0..10 with a Gaussian ideal curve.
// Per round:
//   5. Reject frames with too much head rotation, take a 20% trimmed mean of every metric,
//      and estimate the standard error of the composite from frame-to-frame spread.
//   6. Compare players: delta, probability of a true mog (normal CDF), mog tier, pairwise ELO.

import { PAIRS, MIDLINE, CANONICAL } from './meshPairs.js';

// ---------- small vector helpers ----------
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const mul = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const len = (a) => Math.hypot(a[0], a[1], a[2]);
const unit = (a) => mul(a, 1 / (len(a) || 1));
const mid = (a, b) => mul(add(a, b), 0.5);
const dist2 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]); // in-plane distance (frontal x/y)
const DEG = 180 / Math.PI;

// ---------- landmark indices (MediaPipe 468-point topology) ----------
export const L = {
  forehead: 10, glabella: 9, subnasale: 2, upperLip: 0, lipTop: 13, lipBottom: 14, menton: 152,
  rEyeOuter: 33, rEyeInner: 133, lEyeOuter: 263, lEyeInner: 362,
  rUpperLid: 159, lUpperLid: 386,
  rZygion: 234, lZygion: 454, rGonion: 172, lGonion: 397,
  rMouth: 61, lMouth: 291, rAlar: 129, lAlar: 358,
};

/** MediaPipe normalised landmarks -> pixel-space points (z shares x's scale, per MediaPipe docs). */
export function toPoints(landmarks, width, height) {
  return landmarks.map((p) => [p.x * width, p.y * height, p.z * width]);
}

/**
 * Head frame from the bilateral symmetry of the mesh.
 * ex = normalised sum of (left - right) over all mirror pairs = least-squares symmetry-plane normal.
 * ey = chin->forehead direction, Gram-Schmidt orthogonalised against ex.
 * ez = ex × ey (points out of the face, toward the camera).
 */
export function faceFrame(P) {
  let d = [0, 0, 0];
  let c = [0, 0, 0];
  let n = 0;
  for (const [r, l] of PAIRS) {
    d = add(d, sub(P[l], P[r]));
    c = add(c, mid(P[l], P[r]));
    n++;
  }
  for (const i of MIDLINE) { c = add(c, P[i]); n++; }
  c = mul(c, 1 / n);
  const ex = unit(d);
  const up = sub(P[L.forehead], P[L.menton]);
  const ey = unit(sub(up, mul(ex, dot(up, ex))));
  const ez = cross(ex, ey);
  // Camera looks down +z in image space (MediaPipe: smaller z = closer), so a frontal face has ez ≈ (0,0,-1).
  const yaw = Math.atan2(ez[0], -ez[2]) * DEG;
  const pitch = Math.atan2(-ez[1], -ez[2]) * DEG;
  const roll = Math.atan2(ex[1], ex[0]) * DEG;
  return { c, ex, ey, ez, yaw, pitch, roll };
}

/** Express points in the head frame: x across (subject-left positive), y up, z out of face. */
export function frontalize(P, F) {
  return P.map((p) => {
    const q = sub(p, F.c);
    return [dot(q, F.ex), dot(q, F.ey), dot(q, F.ez)];
  });
}

// ---------- the metric catalogue ----------
// Each metric: raw value -> score via 10·exp(-½·((x-μ)/σ)²), weights sum to 1.
//
// Calibration. MediaPipe mesh points are not identical to anthropometric skin landmarks
// (e.g. mesh "zygion" sits on the outer face contour), so literature ideals cannot be used raw.
// We anchor every metric on MediaPipe's own canonical face mesh — a population-mean face — and
// move it by the literature's ideal-vs-average gap:
//   ratio metrics : μ = canon × (ideal ÷ popMean),  σ = tol × (canon ÷ popMean)
//   angle metrics : μ = canon + (ideal − popMean),  σ = tol
// so a face exactly as far from average as the literature ideal hits μ, on mesh geometry.
export const METRIC_DEFS = [
  { key: 'symmetry', label: 'Symmetry', mode: 'absolute', ideal: 0, tol: 0.035, weight: 0.18, fmt: (v) => `${(v * 100).toFixed(1)}% err`,
    blurb: 'Mean 3D mirror error over 220 bilateral landmark pairs, as a fraction of inter-eye distance.' },
  { key: 'canthalTilt', label: 'Canthal tilt', mode: 'offset', ideal: 7, popMean: 4.5, tol: 3.5, weight: 0.12, fmt: (v) => `${v >= 0 ? '+' : ''}${v.toFixed(1)}°`,
    blurb: 'Angle of the inner→outer eye-corner line vs. the face horizontal. Positive = outer corner higher.' },
  { key: 'midface', label: 'Midface ratio', mode: 'ratio', ideal: 1.0, popMean: 1.03, tol: 0.08, weight: 0.12, fmt: (v) => v.toFixed(3),
    blurb: 'Inter-eye distance ÷ eye-line-to-upper-lip height. Compact midface ≈ 1.0.' },
  { key: 'fwhr', label: 'fWHR', mode: 'ratio', ideal: 2.0, popMean: 1.9, tol: 0.17, weight: 0.10, fmt: (v) => v.toFixed(2),
    blurb: 'Bizygomatic width ÷ upper-face height (upper eyelid → upper lip), Carré & McCormick.' },
  { key: 'esr', label: 'Eye separation', mode: 'ratio', ideal: 0.465, popMean: 0.45, tol: 0.025, weight: 0.10, fmt: (v) => v.toFixed(3),
    blurb: 'Inter-eye distance ÷ bizygomatic width (ESR).' },
  { key: 'jaw', label: 'Jaw width', mode: 'ratio', ideal: 0.82, popMean: 0.76, tol: 0.06, weight: 0.10, fmt: (v) => v.toFixed(3),
    blurb: 'Bigonial (jaw-corner) width ÷ bizygomatic (cheekbone) width.' },
  { key: 'thirds', label: 'Facial thirds', mode: 'ratio', ideal: 1.0, popMean: 0.97, tol: 0.1, weight: 0.10, fmt: (v) => v.toFixed(3),
    blurb: 'Middle third (glabella→subnasale) ÷ lower third (subnasale→menton). Ideal 1 : 1.' },
  { key: 'lowerThird', label: 'Chin : lip', mode: 'ratio', ideal: 2.0, popMean: 2.1, tol: 0.3, weight: 0.06, fmt: (v) => v.toFixed(2),
    blurb: 'Lip line→chin ÷ subnasale→lip line. Classical ideal 2 : 1.' },
  { key: 'goldenMouth', label: 'Mouth : nose', mode: 'ratio', ideal: 1.618, popMean: 1.45, tol: 0.14, weight: 0.06, fmt: (v) => v.toFixed(3),
    blurb: 'Mouth width ÷ alar (nose) width. Golden-ratio ideal φ ≈ 1.618.' },
  { key: 'fifths', label: 'Eye spacing', mode: 'ratio', ideal: 1.0, popMean: 1.07, tol: 0.1, weight: 0.06, fmt: (v) => v.toFixed(3),
    blurb: 'Inner-eye gap ÷ eye width. Rule of fifths: one eye-width apart.' },
];

export const gaussScore = (x, mu, sigma) => 10 * Math.exp(-0.5 * ((x - mu) / sigma) ** 2);

/** Raw metric values from one set of frontalised points. All are scale- and pose-free. */
export function rawMetrics(Q) {
  const rEye = mid(Q[L.rEyeOuter], Q[L.rEyeInner]);
  const lEye = mid(Q[L.lEyeOuter], Q[L.lEyeInner]);
  const ipd = dist2(rEye, lEye);
  const eyeLineY = (rEye[1] + lEye[1]) / 2;

  // Symmetry: reflect subject-right points through the x=0 plane, compare to their left partners.
  let err = 0;
  for (const [r, l] of PAIRS) {
    const a = Q[r];
    const b = Q[l];
    err += Math.hypot(-a[0] - b[0], a[1] - b[1], a[2] - b[2]);
  }
  for (const i of MIDLINE) err += Math.abs(Q[i][0]) * 2; // midline points should sit on the plane
  const symmetry = err / (PAIRS.length + MIDLINE.length) / ipd;

  const tilt = (outer, inner) => Math.atan2(outer[1] - inner[1], Math.abs(outer[0] - inner[0])) * DEG;
  const canthalTilt = (tilt(Q[L.rEyeOuter], Q[L.rEyeInner]) + tilt(Q[L.lEyeOuter], Q[L.lEyeInner])) / 2;

  const upperLipY = Q[L.upperLip][1];
  const midface = ipd / (eyeLineY - upperLipY);

  const bizyg = dist2(Q[L.rZygion], Q[L.lZygion]);
  const lidY = (Q[L.rUpperLid][1] + Q[L.lUpperLid][1]) / 2;
  const fwhr = bizyg / (lidY - upperLipY);

  const esr = ipd / bizyg;
  const jaw = dist2(Q[L.rGonion], Q[L.lGonion]) / bizyg;

  const stomionY = (Q[L.lipTop][1] + Q[L.lipBottom][1]) / 2;
  const subY = Q[L.subnasale][1];
  const thirds = (Q[L.glabella][1] - subY) / (subY - Q[L.menton][1]);
  const lowerThird = (stomionY - Q[L.menton][1]) / (subY - stomionY);

  const goldenMouth = dist2(Q[L.rMouth], Q[L.lMouth]) / dist2(Q[L.rAlar], Q[L.lAlar]);
  const eyeW = (dist2(Q[L.rEyeOuter], Q[L.rEyeInner]) + dist2(Q[L.lEyeOuter], Q[L.lEyeInner])) / 2;
  const fifths = dist2(Q[L.rEyeInner], Q[L.lEyeInner]) / eyeW;

  return { symmetry, canthalTilt, midface, fwhr, esr, jaw, thirds, lowerThird, goldenMouth, fifths };
}

// Resolve mesh-space μ/σ from the canonical (population-mean) mesh. Done once at load.
export const CANONICAL_RAW = (() => {
  const P = CANONICAL.map(([x, y, z]) => [x, -y, -z]); // canonical (y-up, z-to-viewer) -> image-style axes
  return rawMetrics(frontalize(P, faceFrame(P)));
})();
// Tolerance scale: literature tolerances are population SDs; at 1·SD the population-mean face would
// score ~8.4/10. Tightening by 0.6 puts the canonical mean face with typical real-world asymmetry
// (~2% mirror error) at ≈5.5/10 — i.e. the median person lands low in the HTN band.
export const TOLERANCE_SCALE = 0.6;
export const METRICS = METRIC_DEFS.map((m) => {
  const canon = CANONICAL_RAW[m.key];
  if (m.mode === 'ratio') return { ...m, canon, mu: canon * (m.ideal / m.popMean), sigma: TOLERANCE_SCALE * m.tol * (canon / m.popMean) };
  if (m.mode === 'offset') return { ...m, canon, mu: canon + (m.ideal - m.popMean), sigma: TOLERANCE_SCALE * m.tol };
  return { ...m, canon, mu: m.ideal, sigma: TOLERANCE_SCALE * m.tol };
});

/** Score a single frame. Returns pose + raw metrics + per-metric scores + composite. */
export function analyzeFrame(points) {
  const F = faceFrame(points);
  const Q = frontalize(points, F);
  const raw = rawMetrics(Q);
  const scores = {};
  let composite = 0;
  for (const m of METRICS) {
    scores[m.key] = gaussScore(raw[m.key], m.mu, m.sigma);
    composite += m.weight * scores[m.key];
  }
  return { pose: { yaw: F.yaw, pitch: F.pitch, roll: F.roll }, raw, scores, composite };
}

// ---------- statistics ----------
export function trimmedMean(xs, trim = 0.2) {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const k = Math.floor(s.length * trim);
  const t = s.slice(k, s.length - k);
  return t.reduce((a, b) => a + b, 0) / t.length;
}
export function stdev(xs) {
  if (xs.length < 2) return 0;
  const m = xs.reduce((a, b) => a + b, 0) / xs.length;
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1));
}
/** Standard normal CDF (Abramowitz & Stegun 7.1.26 erf approximation, |error| < 1.5e-7). */
export function normCdf(z) {
  const t = 1 / (1 + 0.3275911 * Math.abs(z) / Math.SQRT2);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t
    * Math.exp(-(z * z) / 2);
  return z >= 0 ? (1 + y) / 2 : (1 - y) / 2;
}

export const POSE_LIMITS = { yaw: 15, pitch: 18 };
export const MIN_FRAMES = 8;

/**
 * Aggregate a round's frame analyses into one robust result.
 * Each metric is the 20%-trimmed mean of its raw values over pose-valid frames, then scored.
 * The composite's standard error uses the frame-to-frame spread of per-frame composites, with
 * an effective sample size of n/3 to account for correlation between consecutive video frames.
 */
export function aggregate(frames) {
  const valid = frames.filter((f) => Math.abs(f.pose.yaw) <= POSE_LIMITS.yaw && Math.abs(f.pose.pitch) <= POSE_LIMITS.pitch);
  if (valid.length < MIN_FRAMES) {
    return { ok: false, framesTotal: frames.length, framesUsed: valid.length, composite: 0, se: 0, raw: {}, scores: {} };
  }
  const raw = {};
  const scores = {};
  let composite = 0;
  for (const m of METRICS) {
    raw[m.key] = trimmedMean(valid.map((f) => f.raw[m.key]));
    scores[m.key] = gaussScore(raw[m.key], m.mu, m.sigma);
    composite += m.weight * scores[m.key];
  }
  const nEff = Math.max(1, valid.length / 3);
  const se = stdev(valid.map((f) => f.composite)) / Math.sqrt(nEff);
  return { ok: true, framesTotal: frames.length, framesUsed: valid.length, composite, se, raw, scores, tier: tierFor(composite) };
}

// ---------- looks tier (on the 0..10 composite) ----------
// Lower bound inclusive: a score of exactly 5.0 is HTN, 8.1 is ChadLite, 8.8 is Chad, 9.2 is Ultimate Chad.
export const TIERS = [
  { key: 'ltn', name: 'LTN', min: 0, max: 5 },
  { key: 'htn', name: 'HTN', min: 5, max: 8.1 },
  { key: 'chadlite', name: 'ChadLite', min: 8.1, max: 8.8 },
  { key: 'chad', name: 'Chad', min: 8.8, max: 9.2 },
  { key: 'ultimate', name: 'Ultimate Chad', min: 9.2, max: 10 },
];
export function tierFor(composite) {
  const c = Number.isFinite(composite) ? composite : 0;
  let t = TIERS[0];
  for (const tier of TIERS) if (c >= tier.min) t = tier;
  return t;
}

// ---------- head-to-head ----------
// A gap under TIE_MARGIN is a tie everywhere: verdict text, tile stamps and ELO (score 0.5 each).
export const TIE_MARGIN = 0.05;
export const MOG_TIERS = [
  [0, 'Dead even'], [TIE_MARGIN, 'Razor-thin edge'], [0.25, 'Slight edge'], [0.75, 'Mog'], [1.5, 'Hard mog'], [2.5, 'Total frame mog'],
];
/** A vs B: score gap, probability A's true score is higher (z-test on the gap), and tier. */
export function compare(a, b) {
  const delta = a.composite - b.composite;
  const sd = Math.sqrt(a.se ** 2 + b.se ** 2) || 1e-6;
  const pWin = normCdf(delta / sd);
  let tier = MOG_TIERS[0][1];
  for (const [min, name] of MOG_TIERS) if (Math.abs(delta) >= min) tier = name;
  return { delta, pWin, tier };
}

// ---------- ELO ----------
export const ELO_START = 1000;
export const ELO_K = 32;
export const eloExpected = (ra, rb) => 1 / (1 + 10 ** ((rb - ra) / 400));
/** Margin-of-victory multiplier: 1 for a coin-flip finish, up to 2 for a 3+ point mog. Symmetric, so ELO stays zero-sum. */
export const movMultiplier = (delta) => 1 + Math.min(Math.abs(delta), 3) / 3;

/**
 * Multiplayer round = every pair plays one game. K is split across the n-1 opponents,
 * so a 2-player lobby is exactly classic ELO and the total ELO in the lobby is conserved.
 * players: [{ id, elo, composite, ok }]  ->  { [id]: newElo }
 */
export function updateElo(players, k = ELO_K) {
  const n = players.length;
  const out = {};
  for (const p of players) out[p.id] = p.elo;
  if (n < 2) return out;
  const kk = k / (n - 1);
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const a = players[i];
      const b = players[j];
      const sa = a.composite > b.composite + TIE_MARGIN ? 1 : b.composite > a.composite + TIE_MARGIN ? 0 : 0.5;
      const ea = eloExpected(a.elo, b.elo);
      const change = kk * movMultiplier(a.composite - b.composite) * (sa - ea);
      out[a.id] += change;
      out[b.id] -= change;
    }
  }
  return out;
}

export const RANKS = [
  [0, 'Unranked'], [800, 'Bronze Jaw'], [950, 'Silver Jaw'], [1100, 'Gold Jaw'],
  [1250, 'Platinum Jaw'], [1400, 'Diamond Jaw'], [1600, 'Mogger'], [1850, 'Apex Mogger'],
];
export function rankFor(elo) {
  let r = RANKS[0][1];
  for (const [min, name] of RANKS) if (elo >= min) r = name;
  return r;
}

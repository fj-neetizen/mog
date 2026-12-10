import { describe, it, expect } from 'vitest';
import { CANONICAL, PAIRS, MIDLINE } from '../src/meshPairs.js';
import {
  analyzeFrame, aggregate, compare, updateElo, eloExpected, normCdf, trimmedMean,
  tierFor, TIERS, rankFor, METRICS, ELO_START,
} from '../src/scoring.js';

const rad = (d) => (d * Math.PI) / 180;
function rotate([x, y, z], yaw, pitch, roll) {
  // yaw about y, pitch about x, roll about z (model space: x = subject-left, y = up, z = to viewer)
  let [a, b, c] = [x, y, z];
  [a, c] = [a * Math.cos(rad(yaw)) + c * Math.sin(rad(yaw)), -a * Math.sin(rad(yaw)) + c * Math.cos(rad(yaw))];
  [b, c] = [b * Math.cos(rad(pitch)) - c * Math.sin(rad(pitch)), b * Math.sin(rad(pitch)) + c * Math.cos(rad(pitch))];
  [a, b] = [a * Math.cos(rad(roll)) - b * Math.sin(rad(roll)), a * Math.sin(rad(roll)) + b * Math.cos(rad(roll))];
  return [a, b, c];
}
/** Project model-space mesh into MediaPipe-style image space (x right, y down, z away from camera). */
function project(mesh, { yaw = 0, pitch = 0, roll = 0, scale = 20, cx = 640, cy = 360, mirror = false } = {}) {
  return mesh.map((v) => {
    const [x, y, z] = rotate(v, yaw, pitch, roll);
    return [cx + (mirror ? -1 : 1) * scale * x, cy - scale * y, -scale * z];
  });
}
function rng(seed) {
  return () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5) * 2;
}

describe('mesh topology', () => {
  it('has 220 mirror pairs + 28 midline points covering all 468 vertices', () => {
    expect(PAIRS.length * 2 + MIDLINE.length).toBe(468);
  });
  it('pairs are true mirror images in the canonical mesh', () => {
    for (const [r, l] of PAIRS) {
      expect(CANONICAL[r][0]).toBeCloseTo(-CANONICAL[l][0], 3);
      expect(CANONICAL[r][1]).toBeCloseTo(CANONICAL[l][1], 3);
      expect(CANONICAL[r][0]).toBeLessThan(0);
    }
  });
});

describe('pose invariance', () => {
  const base = analyzeFrame(project(CANONICAL));
  const poses = [
    { yaw: 12 }, { pitch: -10 }, { roll: 25 }, { yaw: -9, pitch: 7, roll: -15 },
    { scale: 7, cx: 100, cy: 900 }, { mirror: true }, { mirror: true, yaw: 10, roll: 8 },
  ];
  for (const pose of poses) {
    it(`metrics unchanged under ${JSON.stringify(pose)}`, () => {
      const r = analyzeFrame(project(CANONICAL, pose));
      for (const m of METRICS) expect(r.raw[m.key]).toBeCloseTo(base.raw[m.key], 6);
      expect(r.composite).toBeCloseTo(base.composite, 6);
    });
  }
  it('recovers head yaw / pitch / roll', () => {
    const r = analyzeFrame(project(CANONICAL, { yaw: 10 }));
    const r0 = analyzeFrame(project(CANONICAL));
    expect(Math.abs(r.pose.yaw - r0.pose.yaw)).toBeCloseTo(10, 4);
    expect(Math.abs(analyzeFrame(project(CANONICAL, { roll: 20 })).pose.roll)).toBeCloseTo(20, 4);
  });
});

describe('metrics', () => {
  it('canonical mesh is perfectly symmetric', () => {
    expect(analyzeFrame(project(CANONICAL)).raw.symmetry).toBeLessThan(1e-9);
  });
  it('asymmetry grows monotonically with injected noise and lowers the score', () => {
    let prev = -1;
    let prevScore = 11;
    for (const noise of [0.02, 0.06, 0.12, 0.2]) {
      const r = rng(42);
      const mesh = CANONICAL.map((v) => v.map((c) => c + noise * r()));
      const a = analyzeFrame(project(mesh));
      expect(a.raw.symmetry).toBeGreaterThan(prev);
      expect(a.scores.symmetry).toBeLessThan(prevScore);
      prev = a.raw.symmetry;
      prevScore = a.scores.symmetry;
    }
  });
  it('raising the outer eye corners increases canthal tilt', () => {
    const mesh = CANONICAL.map((v) => [...v]);
    mesh[33][1] += 0.3;
    mesh[263][1] += 0.3;
    expect(analyzeFrame(project(mesh)).raw.canthalTilt).toBeGreaterThan(analyzeFrame(project(CANONICAL)).raw.canthalTilt + 5);
  });
  it('widening the jaw raises the jaw ratio', () => {
    const mesh = CANONICAL.map((v) => [...v]);
    mesh[172][0] *= 1.1;
    mesh[397][0] *= 1.1;
    expect(analyzeFrame(project(mesh)).raw.jaw).toBeCloseTo(analyzeFrame(project(CANONICAL)).raw.jaw * 1.1, 2);
  });
  it('the population-mean face scores mid-scale', () => {
    const r = rng(3);
    const mesh = CANONICAL.map((v) => v.map((c) => c + 0.1 * r()));
    const c = analyzeFrame(project(mesh)).composite;
    expect(c).toBeGreaterThan(4.5);
    expect(c).toBeLessThan(7);
  });
  it('every metric has a positive tolerance and the weights sum to 1', () => {
    for (const m of METRICS) expect(m.sigma).toBeGreaterThan(0);
    expect(METRICS.reduce((s, m) => s + m.weight, 0)).toBeCloseTo(1, 10);
  });
});

describe('aggregation', () => {
  const frame = (composite, yaw = 0) => ({
    pose: { yaw, pitch: 0, roll: 0 }, composite,
    raw: Object.fromEntries(METRICS.map((m) => [m.key, m.mu])),
  });
  it('rejects scans with too few pose-valid frames', () => {
    const r = aggregate([...Array(20)].map(() => frame(5, 40)));
    expect(r.ok).toBe(false);
    expect(r.framesUsed).toBe(0);
  });
  it('drops off-angle frames and scores ideal metrics as 10', () => {
    const r = aggregate([...Array(30)].map((_, i) => frame(10, i % 3 === 0 ? 30 : 0)));
    expect(r.ok).toBe(true);
    expect(r.framesUsed).toBe(20);
    expect(r.composite).toBeCloseTo(10, 6);
  });
  it('trimmed mean ignores outliers', () => {
    expect(trimmedMean([1, 1, 1, 1, 1, 1, 1, 1, 100, -100])).toBe(1);
  });
});

describe('statistics + comparisons', () => {
  it('normal CDF matches known values', () => {
    expect(normCdf(0)).toBeCloseTo(0.5, 6);
    expect(normCdf(1)).toBeCloseTo(0.841345, 5);
    expect(normCdf(-1.96)).toBeCloseTo(0.024998, 5);
    expect(normCdf(3)).toBeCloseTo(0.99865, 5);
  });
  it('compare gives delta, win probability and tier', () => {
    const c = compare({ composite: 7, se: 0.2 }, { composite: 5, se: 0.2 });
    expect(c.delta).toBe(2);
    expect(c.pWin).toBeGreaterThan(0.999);
    expect(c.tier).toBe('Hard mog');
    expect(compare({ composite: 5.1, se: 0.3 }, { composite: 5, se: 0.3 }).tier).toBe('Razor-thin edge');
    expect(compare({ composite: 5.03, se: 0.3 }, { composite: 5, se: 0.3 }).tier).toBe('Dead even');
  });
  it('looks tiers follow the 0-10 bands with inclusive lower bounds', () => {
    const cases = [
      [0, 'LTN'], [4.99, 'LTN'], [5, 'HTN'], [8.09, 'HTN'], [8.1, 'ChadLite'], [8.79, 'ChadLite'],
      [8.8, 'Chad'], [8.9, 'Chad'], [9.19, 'Chad'], [9.2, 'Ultimate Chad'], [10, 'Ultimate Chad'],
      [NaN, 'LTN'], [-1, 'LTN'],
    ];
    for (const [score, name] of cases) expect(tierFor(score).name).toBe(name);
  });
  it('tiers tile 0..10 with no gaps', () => {
    expect(TIERS[0].min).toBe(0);
    expect(TIERS.at(-1).max).toBe(10);
    for (let i = 1; i < TIERS.length; i++) expect(TIERS[i].min).toBe(TIERS[i - 1].max);
  });
});

describe('ELO', () => {
  it('expected score is 0.5 for equal ratings and complementary', () => {
    expect(eloExpected(1000, 1000)).toBe(0.5);
    expect(eloExpected(1200, 1000) + eloExpected(1000, 1200)).toBeCloseTo(1, 10);
  });
  it('2-player even match, narrow win = classic K/2 swing', () => {
    const r = updateElo([{ id: 'a', elo: 1000, composite: 6.1 }, { id: 'b', elo: 1000, composite: 6.0 }]);
    expect(r.a - 1000).toBeCloseTo(16 * (1 + 0.1 / 3), 6);
  });
  it('a Dead even gap is an ELO tie (no rating change between equals)', () => {
    const r = updateElo([{ id: 'a', elo: 1000, composite: 6.03 }, { id: 'b', elo: 1000, composite: 6.0 }]);
    expect(r.a).toBeCloseTo(1000, 10);
    expect(r.b).toBeCloseTo(1000, 10);
  });
  it('is zero-sum in multiplayer lobbies', () => {
    const players = [
      { id: 'a', elo: 1200, composite: 4 }, { id: 'b', elo: 950, composite: 7.5 },
      { id: 'c', elo: 1000, composite: 6 }, { id: 'd', elo: 1430, composite: 6.02 },
    ];
    const r = updateElo(players);
    const before = players.reduce((s, p) => s + p.elo, 0);
    const after = Object.values(r).reduce((s, v) => s + v, 0);
    expect(after).toBeCloseTo(before, 8);
    expect(r.b).toBeGreaterThan(950);
    expect(r.a).toBeLessThan(1200);
  });
  it('ranks', () => {
    expect(rankFor(ELO_START)).toBe('Silver Jaw');
    expect(rankFor(2000)).toBe('Apex Mogger');
  });
});

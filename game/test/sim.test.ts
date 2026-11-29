import { newWorld, replay } from '../src/core/scenario';
import { step, serialize, deserialize, command } from '../src/core/sim';
import { gravity, lpoint, N_MOON, moonPos, L1_FRAC, L2_FRAC } from '../src/core/bodies';
import { lambert, propagate } from '../src/core/lambert';
import { derive, DESIGNS, NAVIES, laserIntensity } from '../src/core/components';
import { lead, dodgeCone } from '../src/core/combat';
import { losClear } from '../src/core/sensors';
import { lateralDisplacement } from '../src/core/physics';
import { dist, norm, add, scale, sub, V3 } from '../src/core/vec';
import { log } from '../src/core/dmath';
import { cases, close, ok, test } from './harness';
export const __cases = cases;

test('Lagrange points: L1 and L2 at the textbook distances, net co-rotating force ~0', () => {
  close(L1_FRAC, 0.849, 0, 0.002); // 326,400 km from Earth
  close(L2_FRAC, 1.168, 0, 0.002); // 448,900 km
  for (const k of ['L1', 'L2', 'L4', 'L5'] as const) {
    const [p] = lpoint(k, 12345);
    const g = gravity(p, 12345);
    const c: V3 = [-N_MOON * N_MOON * p[0], -N_MOON * N_MOON * p[1], 0];
    ok(norm(sub(g, c)) < 1e-6 * norm(c) + 1e-9, `${k} residual ${norm(sub(g, c))}`);
  }
});

test('Lambert shooting solver hits its target in the Earth-Moon field', () => {
  const [p0] = lpoint('L1', 0);
  const pT = add(moonPos(8 * 3600), [-1.8e7, 9e6, 0]);
  const sol = lambert(p0, pT, 0, 8 * 3600);
  ok(sol.ok, `miss ${sol.miss}`);
  const [x] = propagate(p0, sol.v0, 0, 8 * 3600, Math.min(120, 8 * 3600 / 300));
  ok(dist(x, pT) < 100, `propagated miss ${dist(x, pT)}`);
});

test('ship designer: delta-v follows the rocket equation', () => {
  const d = DESIGNS.Halyard, D = derive(d, NAVIES.B.tech);
  const wet = D.wetKg, fp = d.fusion!.propKg;
  close(D.transitDv, d.fusion!.ve * log(wet / (wet - fp)), 1e-12);
  ok(D.transitAccel > 0.001 * 9.8 && D.transitAccel < 0.02 * 9.8, 'milli-g transit drive');
  ok(D.kickAccel > 0.3 * 9.8 && D.kickAccel <= 3 * 9.80665 + 1e-9, 'kick stage within crew limit');
});

test('laser intensity follows diffraction (1/R^2 far field)', () => {
  const a = laserIntensity(1e6, 3e-7, 2, 1e6, 0), b = laserIntensity(1e6, 3e-7, 2, 2e6, 0);
  close(a / b, 4, 1e-12);
  const w = 1.22 * 3e-7 * 1e6 / 2;
  close(a, 1e6 / (Math.PI * w * w), 1e-12);
});

test('coilgun lead solution intercepts a constant-velocity target; dodge cone = a t^2 / 2', () => {
  const rp: V3 = [1e6, 2e5, 0], rv: V3 = [-300, 800, 0], u = 2e4;
  const [dir, t] = lead(rp, rv, u)!;
  const slug = scale(dir, u * t), tgt = add(rp, scale(rv, t));
  ok(dist(slug, tgt) < 1e-3, `lead error ${dist(slug, tgt)}`);
  close(dodgeCone(9.8, 50), lateralDisplacement(9.8, 50), 1e-15);
});

test('the Moon occults: no line of sight from L1 to L2 through it', () => {
  const [l1] = lpoint('L1', 0), [l2] = lpoint('L2', 0);
  ok(!losClear(l1, l2, 0));
  ok(losClear(l1, add(l2, [0, 2e7, 0]), 0));
});

function runFor(w: ReturnType<typeof newWorld>, t: number) { while (!w.over && w.t < t) step(w); }

test('determinism: same seed gives the same battle', () => {
  const a = newWorld(11, 'B', 'screen'), b = newWorld(11, 'B', 'screen');
  runFor(a, 4 * 3600); runFor(b, 4 * 3600);
  ok(serialize(a) === serialize(b));
});

test('save and load continue identically', () => {
  const a = newWorld(12, 'B', 'mimic');
  runFor(a, 3 * 3600);
  const b = deserialize(serialize(a));
  runFor(a, 5 * 3600); runFor(b, 5 * 3600);
  ok(serialize(a) === serialize(b));
});

test('replay from seed plus orders reproduces the battle', () => {
  const a = newWorld(13, 'B', 'shadow');
  runFor(a, 3600);
  const pk = a.ships.find((s) => s.name === 'Picket North')!;
  command(a, 'B', { c: 'order', ship: pk.id, order: { type: 'hold', ref: { kind: 'lpoint', point: 'L1', offset: [0, 6e7, 0] }, drive: 'transit' } });
  command(a, 'B', { c: 'emcon', ship: pk.id, lidar: true });
  runFor(a, 3 * 3600);
  const b = replay(13, 'B', 'shadow', a.orders, 3 * 3600);
  ok(serialize(a) === serialize(b), 'replayed state differs');
});

test('strict ROE: engaging a contact not identified Hostile costs points', () => {
  const w = newWorld(14, 'B', 'mimic');
  runFor(w, 600);
  const c = w.ships.find((s) => s.name === 'Constellation')!;
  const disguised = w.ships.find((s) => s.side === 'R')!;
  const tr = w.tracks.B[String(disguised.id)];
  ok(tr && tr.ident !== 'H', 'disguised ship should not be identified Hostile yet');
  const before = w.score.B;
  command(w, 'B', { c: 'salvo', ship: c.id, target: disguised.id, count: 1 });
  ok(w.score.B < before, 'penalty applied');
});

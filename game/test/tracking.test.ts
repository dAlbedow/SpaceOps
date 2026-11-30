import { newWorld } from '../src/core/scenario';
import { sensorsTick, losClear } from '../src/core/sensors';
import { kfAlongCross } from '../src/core/kalman';
import { Rng } from '../src/core/rng';
import { Ship, World } from '../src/core/world';
import { add, dist, scale, V3 } from '../src/core/vec';
import { cases, ok, test } from './harness';
export const __cases = cases;

/**
 * A clean geometry: Blue observers and one Red target far from the Earth and Moon, everything
 * else switched off. Positions are moved by hand (constant velocity plus optional observer thrust)
 * and only the sensor model runs, so these tests isolate the tracker.
 */
function rig(ao: boolean, nObs: 1 | 2, opts: { dark?: boolean; lidar?: boolean; obsAccel?: V3 } = {}) {
  const w = newWorld(11, 'B', 'shadow');
  if (ao) w.flags.ao = 1;
  const blues = w.ships.filter((s) => s.side === 'B' && s.design.lidarW > 0 && s.alive);
  const red = w.ships.find((s) => s.side === 'R' && s.alive && s.design.lidarW > 0)!;
  for (const s of w.ships) if (s !== red && !blues.slice(0, nObs).includes(s)) { s.sub.sensors = 0; if (s.side !== 'B') s.p = add(s.p, [0, 0, 1e10]); }
  const base: V3 = [0, 2.2e8, 0]; // well away from both bodies
  const o1 = blues[0], o2 = blues[1];
  o1.p = base; o1.v = [0, 0, 0];
  if (nObs === 2) { o2.p = add(base, [3e7, 3e7, 0]); o2.v = [0, 0, 0]; }
  red.p = add(base, [4e7, 0, 0]); red.v = [-300, 800, 0];
  red.radiators = !opts.dark; red.heat = 0;
  red.posture = opts.dark ? 'dark' : 'quiet'; red.postureBy = 'player';
  o1.lidar = !!opts.lidar;
  w.tracks.B = {};
  const rng = new Rng(3);
  const run = (seconds: number) => {
    for (let k = 0; k < seconds / 2; k++) {
      w.t += 2;
      for (const s of [o1, o2, red]) if (s) {
        const a: V3 = s === o1 && opts.obsAccel ? opts.obsAccel : [0, 0, 0];
        s.v = add(s.v, scale(a, 2)); s.p = add(s.p, scale(s.v, 2));
        if (ao) { s.tdv = add(s.tdv ?? [0, 0, 0], scale(a, 2)); s.tdp = add(s.tdp ?? [0, 0, 0], scale(s.tdv, 2)); }
      }
      sensorsTick(w, rng);
    }
  };
  const tr = () => w.tracks.B[String(red.id)];
  return { w, o1, o2, red, run, tr };
}
const rel = (r: ReturnType<typeof rig>) => {
  const t = r.tr(); const R = dist(r.o1.p, r.red.p);
  const [along] = kfAlongCross(t.kf, [r.o1.p[0], r.o1.p[1]]);
  return { R, along: along / R, miss: dist(t.p, r.red.p) / R };
};

test('rig: line of sight is clear', () => {
  const r = rig(true, 2);
  ok(losClear(r.o1.p, r.red.p, r.w.t) && losClear(r.o2.p, r.red.p, r.w.t), 'clear');
});

test('classic model (flag off) is unchanged: one passive observer converges on range', () => {
  const r = rig(false, 1);
  r.run(1800);
  const x = rel(r);
  ok(x.miss < 0.1, `classic passive range converges (miss ${(x.miss * 100).toFixed(1)}%)`);
});

test('angles only: one still observer cannot range a coasting target', () => {
  const r = rig(true, 1);
  r.run(1800);
  const x = rel(r);
  ok(x.along > 0.2, `range sigma stays large: ${(x.along * 100).toFixed(0)}% of range`);
});

test('angles only: a second observer at a wide angle triangulates', () => {
  const r = rig(true, 2);
  r.run(600);
  const x = rel(r);
  ok(x.along < 0.02, `range sigma ${(x.along * 100).toFixed(2)}%`);
  ok(x.miss < 0.03, `actual miss ${(x.miss * 100).toFixed(2)}%`);
});

test('angles only: the observer burning across the line of sight builds range (parallax)', () => {
  const still = rig(true, 1); still.run(3600);
  const burn = rig(true, 1, { obsAccel: [0, 0.2, 0] }); burn.run(3600);
  const a = rel(still), b = rel(burn);
  ok(b.along < a.along / 2, `burning ${(b.along * 100).toFixed(1)}% vs still ${(a.along * 100).toFixed(1)}%`);
  ok(b.miss < a.miss, `miss burning ${(b.miss * 100).toFixed(1)}% vs still ${(a.miss * 100).toFixed(1)}%`);
});

test('angles only: lidar ranges at once', () => {
  const r = rig(true, 1, { lidar: true });
  r.red.p = add(r.o1.p, [2e7, 0, 0]);
  r.run(60);
  const x = rel(r);
  ok(x.miss < 0.001, `miss ${(x.miss * 100).toFixed(3)}%`);
});

test('angles only: a dark ship is guessed farther away than it is', () => {
  const q = rig(true, 1); q.red.p = add(q.o1.p, [1.2e7, 0, 0]); q.run(30);
  const d = rig(true, 1, { dark: true }); d.red.p = add(d.o1.p, [1.2e7, 0, 0]); d.run(30);
  const gq = dist(q.tr().p, q.o1.p) / dist(q.red.p, q.o1.p), gd = dist(d.tr().p, d.o1.p) / dist(d.red.p, d.o1.p);
  ok(gd > 3 * gq && gd > 3, `brightness range: quiet x${gq.toFixed(2)}, dark x${gd.toFixed(2)}`);
});

test('angles only: a track that loses contact coasts and its ellipse grows', () => {
  const r = rig(true, 2);
  r.run(600);
  const e0 = r.tr().err;
  r.o1.sub.sensors = 0; r.o2.sub.sensors = 0;
  r.run(300);
  const t = r.tr();
  ok(t && t.coast, 'still held, coasting');
  ok(t.err > e0 * 1.2, `ellipse grew: ${e0.toFixed(0)} -> ${t.err.toFixed(0)} m`);
  ok(dist(t.p, r.red.p) < 3 * t.err + 1e4, 'prediction stays near the truth for a coasting target');
});

import { newWorld } from '../src/core/scenario';
import { step, command, serialize, deserialize, rehydrate } from '../src/core/sim';
import { solutionOf, assumeClass, classIntensity } from '../src/core/solution';
import { Ship, World } from '../src/core/world';
import { add, dist, sub, unit, V3 } from '../src/core/vec';
import { cases, ok, test } from './harness';
export const __cases = cases;

/**
 * One Blue missile ship and one inert Red target in clear space, everything else far away.
 * Angles-only tracking on. Returns the world with Blue holding a track on the target.
 */
function duel(range = 1.5e7): { w: World; shooter: Ship; target: Ship } {
  const w = newWorld(21, 'B', 'shadow');
  w.flags.ao = 1;
  const shooter = w.ships.find((s) => s.side === 'B' && s.alive && s.weapons.some((x) => x.def.kind === 'missiles'))!;
  const target = w.ships.find((s) => s.side === 'R' && s.alive && s.design.lidarW > 0)!;
  for (const s of w.ships) if (s !== shooter && s !== target) { s.p = add(s.p, [0, 0, 1e10]); s.sub.sensors = 0; }
  for (const st of w.structs) st.p = add(st.p, [0, 0, 1e10]);
  const base: V3 = [0, 2.4e8, 0];
  shooter.p = base; shooter.v = [0, 0, 0];
  target.p = add(base, [range, 0, 0]); target.v = [0, 300, 0];
  command(w, 'B', { c: 'order', ship: shooter.id, order: { type: 'coast' } });
  command(w, 'B', { c: 'posture', ship: shooter.id, posture: 'dark' });
  command(w, 'B', { c: 'rules', ship: shooter.id, missile: false, hit: false, sink: true });
  command(w, 'B', { c: 'roe', ship: shooter.id, roe: 'hold' });
  target.order = { type: 'coast' }; target.decoys = 0; target.autoDecoy = false; target.roe = 'hold';
  for (const ws of target.weapons) { ws.mode = 'hold'; ws.ammo = 0; }
  target.posture = 'quiet'; target.postureBy = 'player';
  let n = 0;
  while (!w.tracks.B[String(target.id)] && n++ < 200) step(w, 2);
  return { w, shooter, target };
}

test('solution readout: one dark observer is a poor solution; the hint says what to do', () => {
  const { w, shooter, target } = duel();
  const tr = w.tracks.B[String(target.id)];
  ok(tr, 'tracked');
  const sol = solutionOf(w, tr, [shooter.p[0], shooter.p[1]]);
  ok(sol.grade === 'poor', `grade ${sol.grade} (rel ${sol.rel.toFixed(3)})`);
  ok(/lidar|second ship|assume/.test(sol.hint), sol.hint);
});

test('lidar ping: one look ranges the target, then the lidar goes back off', () => {
  const { w, shooter, target } = duel();
  command(w, 'B', { c: 'ping', ship: shooter.id });
  let lit = false;
  for (let i = 0; i < 6; i++) { step(w, 1); lit = lit || shooter.lidar; }
  ok(lit, 'lidar was on during the ping');
  for (let i = 0; i < 10; i++) step(w, 1);
  ok(!shooter.lidar, 'off again (DARK)');
  const tr = w.tracks.B[String(target.id)];
  const sol = solutionOf(w, tr, [shooter.p[0], shooter.p[1]]);
  ok(sol.grade === 'good', `after the ping: ${sol.grade} (rel ${sol.rel.toFixed(4)})`);
  ok(dist(tr.p, target.p) < 0.02 * dist(shooter.p, target.p), 'and the estimate is right');
});

test('assume a class (after telescope inspection): the right class lands close, a wrong one does not', () => {
  const right = duel(), wrong = duel();
  for (const x of [right, wrong]) { command(x.w, 'B', { c: 'tele', ship: x.shooter.id, track: x.target.id }); for (let i = 0; i < 160; i++) step(x.w, 2); }
  const tr1 = right.w.tracks.B[String(right.target.id)], tr2 = wrong.w.tracks.B[String(wrong.target.id)];
  ok(assumeClass(right.w, 'B', tr1, right.target.cls, false) === 'ok', 'accepted');
  const other = ['Mote', 'Kestrel', 'Ridgeback'].find((c) => c !== wrong.target.cls && classIntensity(c, 'R', false) > 0)!;
  ok(assumeClass(wrong.w, 'B', tr2, other, false) === 'ok', 'accepted');
  const e1 = dist(tr1.p, right.target.p) / dist(right.shooter.p, right.target.p);
  const e2 = dist(tr2.p, wrong.target.p) / dist(wrong.shooter.p, wrong.target.p);
  ok(e1 < 0.15, `right class: ${(e1 * 100).toFixed(1)}% off`);
  ok(e2 > e1 * 2, `wrong class (${other}): ${(e2 * 100).toFixed(1)}% off`);
});

test('assume refuses when geometry is already better', () => {
  const { w, shooter, target } = duel();
  command(w, 'B', { c: 'ping', ship: shooter.id });
  for (let i = 0; i < 6; i++) step(w, 1);
  const tr = w.tracks.B[String(target.id)];
  ok(/Geometry/.test(assumeClass(w, 'B', tr, target.cls, false)), 'refused');
});

test('gate: missiles fired on a poor solution never find the target; on a good one their seekers lock', () => {
  const run = (good: boolean): { locked: number; fired: number } => {
    const { w, shooter, target } = duel();
    const tr = w.tracks.B[String(target.id)];
    const r = dist(shooter.p, target.p), u = unit(sub(target.p, shooter.p));
    // the same track either ranged exactly (as after a ping) or 60% long (a typical unranged guess)
    const k = good ? 1 : 1.6;
    tr.kf.x[0] = shooter.p[0] + u[0] * r * k; tr.kf.x[1] = shooter.p[1] + u[1] * r * k;
    tr.kf.x[2] = target.v[0]; tr.kf.x[3] = target.v[1];
    tr.rho = good ? 1e-4 : 0.6;
    tr.p = [tr.kf.x[0], tr.kf.x[1], 0];
    command(w, 'B', { c: 'salvo', ship: shooter.id, target: target.id, count: 4 });
    const ids = new Set(w.missiles.filter((m) => !m.dummy).map((m) => m.id));
    const locked = new Set<number>();
    const t1 = w.t + 3 * 3600;
    while (w.t < t1 && w.missiles.some((m) => m.alive)) {
      step(w);
      for (const m of w.missiles) if (ids.has(m.id) && m.seeker === target.id) locked.add(m.id);
    }
    return { locked: locked.size, fired: ids.size };
  };
  const g = run(true), p = run(false);
  ok(g.fired === 4 && p.fired === 4, 'four each');
  ok(g.locked >= 3, `good solution: ${g.locked} of 4 seekers locked on`);
  ok(p.locked === 0, `poor solution: ${p.locked} of 4 seekers ever found it`);
});

test('replay with ping and assume commands is exact', () => {
  const a = newWorld(13, 'B', 'shadow');
  a.flags.ao = 1;
  const runFor = (s: number) => { const t = a.t + s; while (!a.over && a.t < t) step(a, t - a.t); };
  runFor(3600);
  const s = a.ships.find((x) => x.side === 'B' && x.alive && x.design.lidarW > 0)!;
  command(a, 'B', { c: 'ping', ship: s.id });
  const k = Object.keys(a.tracks.B).find((id) => a.tracks.B[id].kind === 'ship' && a.tracks.B[id].flux);
  if (k) command(a, 'B', { c: 'assume', ship: s.id, track: Number(k), cls: 'Ridgeback' });
  runFor(3600);
  // replay needs the flag set before the first step: rebuild by hand
  const b = newWorld(13, 'B', 'shadow'); b.flags.ao = 1;
  let i = 0;
  const apply = () => { while (i < a.orders.length && a.orders[i].t <= b.t) { const o = a.orders[i++]; command(b, o.side, o.cmd, true); } };
  apply();
  while (!b.over && b.t < a.t) { step(b, a.t - b.t); apply(); }
  ok(serialize(a) === serialize(b), 'replayed state differs');
  const c = rehydrate(deserialize(serialize(a)));
  ok(c.flags.ao === 1, 'flag survives save/load');
});

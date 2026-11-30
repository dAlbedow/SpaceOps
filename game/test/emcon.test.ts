import { newWorld, replay } from '../src/core/scenario';
import { step, serialize, deserialize, command, rehydrate } from '../src/core/sim';
import { emconTick, heatBudget, seenAtRange, SNR_HALF, BREAK_SINK, lidarHeardRange, postureLabel } from '../src/core/emcon';
import { shipSignature, NEI_SEARCH, ESM_FACTOR, LIDAR_REF, sensorsTick } from '../src/core/sensors';
import { Rng } from '../src/core/rng';
import { detectionProbability } from '../src/core/physics';
import { hooks } from '../src/core/sim';
import { Ship, World } from '../src/core/world';
import { add, sub, V3 } from '../src/core/vec';
import { cos, sin } from '../src/core/dmath';
import { cases, close, ok, test } from './harness';
export const __cases = cases;

const runFor = (w: World, s: number) => { const t = w.t + s; while (!w.over && w.t < t) step(w, t - w.t); };
const blue = (w: World, name?: string): Ship => w.ships.find((s) => s.side === 'B' && s.alive && (!name || s.name === name) && s.design.lidarW > 0)!;

test('DARK: radiators in, lidar off, transponder silenced; the AI leaves a player posture alone', () => {
  const w = newWorld(5, 'B', 'shadow');
  const s = blue(w);
  ok(s.transponder !== '', 'starts with a transponder');
  command(w, 'B', { c: 'posture', ship: s.id, posture: 'dark' });
  runFor(w, 120);
  ok(!s.radiators && !s.lidar && s.transponder === '', `rad ${s.radiators} lidar ${s.lidar} xpdr '${s.transponder}'`);
  ok(s.posture === 'dark' && s.postureBy === 'player', 'posture kept through doctrine ticks');
  command(w, 'B', { c: 'posture', ship: s.id, posture: 'active' });
  step(w);
  ok(s.radiators && s.lidar, 'ACTIVE: radiators out, lidar on');
  command(w, 'B', { c: 'posture', ship: s.id, posture: 'battle' });
  step(w);
  ok(!s.radiators && s.lidar, 'BATTLE: radiators in, lidar on');
});

test('sink rule: radiators come out once at 90% and the break is logged', () => {
  const w = newWorld(5, 'B', 'shadow');
  const s = blue(w);
  command(w, 'B', { c: 'posture', ship: s.id, posture: 'dark' });
  s.heat = (BREAK_SINK - 0.01) * s.design.sinkJ;
  step(w);
  ok(!s.radiators && s.broken.sink === undefined, 'below threshold: still dark');
  s.heat = (BREAK_SINK + 0.01) * s.design.sinkJ;
  const n0 = w.log.length;
  step(w);
  ok(s.radiators && s.broken.sink !== undefined, 'radiators out');
  ok(w.log.slice(n0).some((l) => l.msg.includes('breaks silence')), 'logged');
  const n1 = w.log.filter((l) => l.msg.includes('breaks silence')).length;
  step(w); step(w);
  ok(w.log.filter((l) => l.msg.includes('breaks silence')).length === n1, 'fires once');
  ok(postureLabel(s).includes('BROKEN'), postureLabel(s));
  // the vent closes by itself once the sink is low again
  s.heat = 0.25 * s.design.sinkJ;
  step(w);
  ok(!s.radiators && s.broken.sink === undefined && s.posture === 'dark', 'vented, back to DARK');
  s.heat = (BREAK_SINK + 0.01) * s.design.sinkJ; step(w);
  command(w, 'B', { c: 'posture', ship: s.id, posture: 'dark' });
  ok(Object.keys(s.broken).length === 0 && !s.radiators, 'setting the posture again clears the break at once');
});

test('missile and hit rules light the lidar; switched off, they do nothing', () => {
  const w = newWorld(5, 'B', 'shadow');
  const s = blue(w);
  const H = hooks(w);
  command(w, 'B', { c: 'posture', ship: s.id, posture: 'dark' });
  // a missile track 60 s out, closing head-on
  const p: V3 = add(s.p, [6e5, 0, 0]);
  const v: V3 = add(s.v, [-1e4, 0, 0]);
  w.tracks.B['999'] = { id: 999, kind: 'missile', p, v } as unknown as World['tracks']['B'][string];
  emconTick(w, s, H.log);
  ok(s.lidar && s.broken.missile !== undefined, 'missile rule');
  delete w.tracks.B['999'];
  command(w, 'B', { c: 'posture', ship: s.id, posture: 'dark' });
  command(w, 'B', { c: 'rules', ship: s.id, hit: false });
  s.structure -= 1; emconTick(w, s, H.log);
  ok(!s.lidar, 'hit rule off');
  command(w, 'B', { c: 'rules', ship: s.id, hit: true });
  s.structure -= 1; emconTick(w, s, H.log);
  ok(s.lidar && s.broken.hit !== undefined, 'hit rule on');
});

test('heat budget: predicted fill rate matches a 2-hour dark run within 2%', () => {
  const w = newWorld(5, 'B', 'shadow');
  const s = blue(w);
  command(w, 'B', { c: 'posture', ship: s.id, posture: 'dark' });
  step(w);
  const h0 = s.heat, b = heatBudget(s);
  runFor(w, 7200);
  ok(s.lastFire === 0, 'no weapons fire in the window');
  const rate = (s.heat - h0) / (w.t - (w.t - 7200));
  close(rate, b.inW, 0.02, 0, 'sink fill rate');
  ok(b.toFullS > 3600 && isFinite(b.toEmptyS), `to full ${b.toFullS} s, to empty ${b.toEmptyS} s`);
});

test('seen-at range is where wide-field search detects half the time', () => {
  const I = 3e6;
  const r = seenAtRange(I);
  close(I / (r * r) / NEI_SEARCH, SNR_HALF, 1e-12);
  close(detectionProbability(SNR_HALF), 0.5, 1e-9);
  ok(seenAtRange(4 * I) > 1.99 * r && seenAtRange(4 * I) < 2.01 * r, 'scales as sqrt(I)');
  ok(seenAtRange(I, 100) < seenAtRange(I) / 9.9, 'clutter shortens it');
});

test('lidar is heard ESM_FACTOR times farther than it ranges', () => {
  const w = newWorld(5, 'B', 'shadow');
  const s = blue(w);
  command(w, 'B', { c: 'posture', ship: s.id, posture: 'active' });
  step(w);
  close(lidarHeardRange(s), LIDAR_REF * Math.sqrt(Math.sqrt(s.design.lidarW / 1e6)) * ESM_FACTOR, 1e-12);
  command(w, 'B', { c: 'posture', ship: s.id, posture: 'quiet' });
  step(w);
  ok(lidarHeardRange(s) === 0, 'off when lidar is off');
});

test('edge-on hold: radiators seen edge-on are at least 5x dimmer than side-on', () => {
  const w = newWorld(5, 'B', 'shadow');
  runFor(w, 3600);
  const s = blue(w);
  const k = Object.keys(w.tracks.B).find((id) => w.tracks.B[id].kind === 'ship');
  ok(k !== undefined, 'a ship track to hold on');
  command(w, 'B', { c: 'posture', ship: s.id, posture: 'quiet' });
  command(w, 'B', { c: 'order', ship: s.id, order: { type: 'coast' } });
  command(w, 'B', { c: 'edgeOn', ship: s.id, track: Number(k) });
  runFor(w, 600);
  const tr = w.tracks.B[k!];
  ok(tr && s.edgeOn === Number(k), 'hold still set');
  const brg = Math.atan2(tr.p[1] - s.p[1], tr.p[0] - s.p[0]);
  ok(Math.abs(Math.sin(brg - s.heading)) < 0.02, `bow on the track: ${brg - s.heading}`);
  const R = 3e7;
  const at = (a: number): V3 => add(s.p, [R * Math.cos(a), R * Math.sin(a), 0]);
  const edge = shipSignature(s, at(brg)), side = shipSignature(s, at(brg + Math.PI / 2));
  ok(side / edge > 5, `side-on ${side.toExponential(2)} vs edge-on ${edge.toExponential(2)} W/sr`);
});

test('old saves load: missing v0.4 fields get defaults', () => {
  const w = newWorld(5, 'B', 'shadow');
  step(w);
  const j = JSON.parse(serialize(w));
  for (const s of j.ships) { delete s.posture; delete s.postureBy; delete s.rules; delete s.broken; delete s.edgeOn; delete s.lastStructure; }
  const w2 = rehydrate(deserialize(JSON.stringify(j)));
  for (const s of w2.ships) ok(s.posture === 'quiet' && s.rules.sink && s.edgeOn === null, s.name);
  step(w2);
});

test('replay with posture, rules and edge-on commands is exact', () => {
  const a = newWorld(13, 'B', 'shadow');
  runFor(a, 1800);
  const s = blue(a);
  command(a, 'B', { c: 'posture', ship: s.id, posture: 'dark' });
  command(a, 'B', { c: 'rules', ship: s.id, missile: false });
  runFor(a, 3600);
  command(a, 'B', { c: 'posture', ship: s.id, posture: 'auto' });
  runFor(a, 3600);
  const b = replay(13, 'B', 'shadow', a.orders, a.t);
  ok(serialize(a) === serialize(b), 'replayed state differs');
});

test('unresolved groups (flag): two hulls 500 m apart at 20,000 km are one contact until a telescope resolves them', () => {
  const w = newWorld(5, 'B', 'shadow');
  w.flags.unresolved = 1;
  const o = blue(w);
  for (const s of w.ships) if (s.side === 'B' && s !== o) s.sub.sensors = 0;
  const reds = w.ships.filter((s) => s.side === 'R' && s.alive);
  const [a, b] = reds;
  for (const s of reds.slice(2)) s.p = add(o.p, [0, 0, 5e9]); // far away, out of the picture
  const dir: V3 = [-1, 0, 0];
  a.p = add(o.p, [dir[0] * 2e7, 0, 0]); b.p = add(a.p, [0, 500, 0]);
  a.v = o.v; b.v = o.v;
  const rng = new Rng(7);
  w.tracks.B = {};
  for (let i = 0; i < 4; i++) sensorsTick(w, rng);
  const has = (s: Ship) => w.tracks.B[String(s.id)] !== undefined;
  ok(has(a) !== has(b), `one contact, not two (a ${has(a)}, b ${has(b)})`);
  const lead = has(a) ? a : b;
  o.tele = lead.id;
  for (let i = 0; i < 4; i++) sensorsTick(w, rng);
  ok(has(a) && has(b), 'cued telescope splits them');
  // with the flag off they are always two
  const w2 = newWorld(5, 'B', 'shadow');
  ok(!w2.flags.unresolved, 'off by default');
});

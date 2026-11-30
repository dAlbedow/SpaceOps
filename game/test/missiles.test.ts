import { newWorld } from '../src/core/scenario';
import { step, command } from '../src/core/sim';
import { MISSILES, MissileType, derive, DESIGNS, NAVIES } from '../src/core/components';
import { Ship, World } from '../src/core/world';
import { add, dist, sub, unit, V3 } from '../src/core/vec';
import { cases, ok, test } from './harness';
export const __cases = cases;

/**
 * One Blue missile ship and one Red target in clear space, everything else far away. The target
 * coasts across the line of sight with its point defence held; the Blue track is set exact (as
 * after a lidar ping), so these tests isolate the missile, not the tracker.
 */
function duel(mtype: MissileType, opts: { range?: number; cross?: number; targetDecoys?: number; shooterPosture?: 'dark' | 'active' } = {}) {
  const w = newWorld(21, 'B', 'shadow');
  const shooter = w.ships.find((s) => s.side === 'B' && s.alive && s.weapons.some((x) => x.def.kind === 'missiles'))!;
  const target = w.ships.find((s) => s.side === 'R' && s.alive && s.cls === 'Ridgeback')!;
  for (const s of w.ships) if (s !== shooter && s !== target) { s.p = add(s.p, [0, 0, 1e10]); s.sub.sensors = 0; }
  for (const st of w.structs) st.p = add(st.p, [0, 0, 1e10]);
  const base: V3 = [0, 2.4e8, 0];
  const R = opts.range ?? 1.5e7;
  shooter.p = base; shooter.v = [0, 0, 0];
  target.p = add(base, [R, 0, 0]); target.v = [0, opts.cross ?? 300, 0];
  const cell = shooter.weapons.find((x) => x.def.kind === 'missiles')!;
  cell.def = { ...cell.def, missile: mtype } as typeof cell.def; cell.ammo = 8;
  command(w, 'B', { c: 'order', ship: shooter.id, order: { type: 'coast' } });
  command(w, 'B', { c: 'posture', ship: shooter.id, posture: opts.shooterPosture ?? 'dark' });
  command(w, 'B', { c: 'rules', ship: shooter.id, missile: false, hit: false, sink: true });
  command(w, 'B', { c: 'roe', ship: shooter.id, roe: 'hold' });
  target.order = { type: 'coast' }; target.roe = 'hold';
  target.decoys = opts.targetDecoys ?? 0; target.autoDecoy = (opts.targetDecoys ?? 0) > 0;
  for (const ws of target.weapons) { ws.mode = 'hold'; if (ws.def.kind !== 'laser') ws.ammo = 0; }
  target.posture = 'quiet'; target.postureBy = 'player';
  let n = 0;
  while (!w.tracks.B[String(target.id)] && n++ < 300) step(w, 2);
  const tr = w.tracks.B[String(target.id)];
  tr.kf.x[0] = target.p[0]; tr.kf.x[1] = target.p[1]; tr.kf.x[2] = target.v[0]; tr.kf.x[3] = target.v[1];
  tr.p = [...target.p] as V3; tr.v = [...target.v] as V3; tr.rho = 1e-4;
  return { w, shooter, target };
}
function salvo(d: ReturnType<typeof duel>, n = 4) {
  const { w, shooter, target } = d;
  const s0 = target.structure;
  command(w, 'B', { c: 'salvo', ship: shooter.id, target: target.id, count: n });
  const ids = new Set(w.missiles.map((m) => m.id));
  const locked = new Set<number>(); let staged = 0, sawTrack = false;
  const t1 = w.t + 3 * 3600;
  while (w.t < t1 && w.missiles.some((m) => m.alive && ids.has(m.id))) {
    step(w);
    for (const m of w.missiles) if (ids.has(m.id)) { if (m.seeker === target.id) locked.add(m.id); if (m.stage === 2) staged++; }
    if (Object.values(w.tracks.R).some((t) => t.kind === 'missile')) sawTrack = true;
  }
  return { dmg: s0 - target.structure, locked: locked.size, staged, sawTrack, hits: (w.stats['htk:B'] ?? 0) + (w.stats['frag:B'] ?? 0) };
}

test('catalogue: every missile type is complete and the two-stage numbers add up', () => {
  for (const [k, M] of Object.entries(MISSILES)) {
    ok(M.name && M.dv > 0 && M.accel > 0 && M.mass > 0 && M.shieldJm2 > 0 && M.cost > 0, k);
    ok(!M.kv || (M.kv.mass < M.mass && M.kv.dv > 0), `${k} kill vehicle`);
    ok(M.warhead !== 'none' || M.dummyOnly, `${k}: no warhead means a decoy missile`);
  }
  ok(derive({ ...DESIGNS.Constellation, weapons: DESIGNS.Constellation.weapons.map((x) => x.kind === 'missiles' ? { ...x, missile: 'glaive' as const } : x) }, NAVIES.B.tech).cost > 0, 'designs can carry variants');
});

test('two-stage: a Glaive kill vehicle hits a crossing target that a Lance misses', () => {
  const lance = salvo(duel('lance'));
  const glaive = salvo(duel('glaive'));
  ok(glaive.staged > 0, 'the kill vehicles separated');
  ok(glaive.hits >= 1 && glaive.dmg > 0, `Glaive: ${glaive.hits} hits, ${glaive.dmg.toFixed(1)} damage`);
  ok(glaive.hits > lance.hits, `Glaive ${glaive.hits} vs Lance ${lance.hits} hits`);
});

test('imaging seeker: Pikes stay on the ship through its decoys better than Lances', () => {
  // a slow target so terminal divert is not the limit; it drops decoys when the missiles close
  const lance = salvo(duel('lance', { cross: 30, targetDecoys: 6 }));
  const pike = salvo(duel('pike', { cross: 30, targetDecoys: 6 }));
  ok(pike.hits >= lance.hits, `Pike ${pike.hits} vs Lance ${lance.hits} hits through decoys`);
  ok(pike.hits >= 1, `Pike hits: ${pike.hits}`);
});

test('semi-active lidar: no lock while the shooter is dark; locks while it illuminates', () => {
  const dark = salvo(duel('harrier', { range: 1.2e7, cross: 30, shooterPosture: 'dark' }));
  const lit = salvo(duel('harrier', { range: 1.2e7, cross: 30, shooterPosture: 'active' }));
  ok(dark.locked === 0, `dark: ${dark.locked} locked`);
  ok(lit.locked >= 3, `illuminated: ${lit.locked} of 4 locked`);
});

test('decoy missile: a Wisp salvo is seen as missiles by the target but does no damage', () => {
  const r = salvo(duel('wisp', { cross: 30 }));
  ok(r.sawTrack, 'the target tracked them as missiles');
  ok(r.dmg === 0 && r.hits === 0, 'no damage');
});

import { newTaskForce, replay } from '../src/core/scenario';
import { step, serialize } from '../src/core/sim';
import { dist } from '../src/core/vec';
import { World } from '../src/core/world';
import { cases, ok, test } from './harness';
export const __cases = cases;
const runFor = (w: World, s: number) => { const t = w.t + s; while (!w.over && w.t < t) step(w, t - w.t); };

test('Trojan Gate: both task forces and the relay are set up', () => {
  const w = newTaskForce(1);
  const n = (side: string, cls?: string) => w.ships.filter((s) => s.side === side && (!cls || s.cls === cls)).length;
  ok(n('B', 'Constellation') === 3 && n('B', 'Halyard') === 4 && n('B', 'Watchman') === 2, 'Atlantic order of battle');
  ok(n('R', 'Mote') === 6 && n('R', 'Ridgeback') >= 3 && n('R', 'Kestrel') >= 2 && n('R') === 12, 'Meridian order of battle');
  ok(w.structs.length === 1 && w.structs[0].noStrike && w.structs[0].kind === 'depot', 'one no-strike relay');
  const types = new Set(w.ships.flatMap((s) => s.weapons.filter((x) => x.def.kind === 'missiles').map((x) => (x.def as { missile: string }).missile)));
  for (const t of ['glaive', 'pike', 'lance', 'wisp', 'sparrow', 'harrier']) ok(types.has(t), `carries ${t}`);
  ok(!!w.flags.ao && w.endT === 36 * 3600, 'angles-only, 36 h');
});

test('Trojan Gate: the forces converge on the relay in the first hours', () => {
  const w = newTaskForce(2);
  const relay = w.structs[0];
  const d = (side: string) => Math.min(...w.ships.filter((s) => s.side === side && s.alive && s.cls !== 'Mote').map((s) => dist(s.p, relay.p)));
  const b0 = d('B'), r0 = d('R');
  runFor(w, 4 * 3600);
  ok(d('B') < b0 * 0.85 && d('R') < r0 * 0.85, `closing: B ${(b0 / 1e6).toFixed(0)} -> ${(d('B') / 1e6).toFixed(0)} Mm, R ${(r0 / 1e6).toFixed(0)} -> ${(d('R') / 1e6).toFixed(0)} Mm`);
  ok(!w.over, 'still running');
});

test('Trojan Gate: replay from seed plus orders is exact', () => {
  const a = newTaskForce(3);
  runFor(a, 3600);
  const s = a.ships.find((x) => x.side === 'B' && x.cls === 'Halyard')!;
  // a player order mid-game
  const cmd = { c: 'posture' as const, ship: s.id, posture: 'dark' as const };
  a.orders.push({ t: a.t, side: 'B', ship: s.id, cmd });
  s.posture = 'dark'; s.postureBy = 'player'; s.broken = {}; s.radiators = false; s.lidar = false; s.transponder = '';
  runFor(a, 2 * 3600);
  const b = replay(3, 'B', 'screen', a.orders, a.t, 'taskforce');
  ok(serialize(a) === serialize(b), 'replayed state differs');
});

test('Trojan Gate: the battle ends when one side cannot fight', () => {
  const w = newTaskForce(4);
  for (const s of w.ships) if (s.side === 'R' && s.cls !== 'Mote') { s.alive = false; s.killed = true; }
  step(w);
  ok(w.over && /Monsoon can no longer fight/.test(w.result), w.result);
});

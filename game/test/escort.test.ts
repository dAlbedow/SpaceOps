import { newEscort, replay } from '../src/core/scenario';
import { step, command, serialize } from '../src/core/sim';
import { Engine, OutMsg } from '../src/ui/engine';
import { engagementPlan } from '../src/core/engage';
import { cases, ok, test } from './harness';
export const __cases = cases;

const run = (w: ReturnType<typeof newEscort>, t = 13 * 3600) => { while (!w.over && w.t < t) step(w); };

test('tutorial: an escort flying its doctrine brings Marigold home', () => {
  const w = newEscort(1); run(w);
  ok(w.result.startsWith('Tutorial complete'), w.result);
});

test('tutorial: an escort that drifts away lets the cutter board her', () => {
  const w = newEscort(1);
  const h = w.ships.find((s) => s.name === 'Halyard')!;
  command(w, 'B', { c: 'order', ship: h.id, order: { type: 'coast' } });
  command(w, 'B', { c: 'roe', ship: h.id, roe: 'hold' });
  run(w);
  ok(w.result.includes('boarded'), w.result);
});

test('tutorial: the cutter is not Hostile until it acts (crisis ROE)', () => {
  const w = newEscort(2); run(w, 1800);
  const c = w.ships.find((s) => s.cls === 'Cutter')!;
  const tr = w.tracks.B[String(c.id)];
  ok(!tr || tr.ident !== 'H', `ident ${tr?.ident}`);
});

test('weapon mode hold: the ship never fires', () => {
  const w = newEscort(1);
  const h = w.ships.find((s) => s.name === 'Halyard')!;
  h.weapons.forEach((_, i) => command(w, 'B', { c: 'mode', ship: h.id, weapon: i, mode: 'hold' }));
  command(w, 'B', { c: 'roe', ship: h.id, roe: 'hold' });
  run(w, 6 * 3600);
  ok(!(w.stats['slugFired:B'] > 0) && !(w.stats['pdLaser:B'] > 0) && !(w.stats['flak:B'] > 0), JSON.stringify(w.stats));
});

test('replay reproduces a tutorial game with player orders', () => {
  const a = newEscort(3); run(a, 1200);
  const h = a.ships.find((s) => s.name === 'Halyard')!;
  command(a, 'B', { c: 'mode', ship: h.id, weapon: 1, mode: 'pd-area' });
  command(a, 'B', { c: 'order', ship: h.id, order: { type: 'node', t: a.t + 900, dir: [0, 1, 0], dv: 50, drive: 'kick' } });
  run(a, 3 * 3600);
  const b = replay(3, 'B', 'screen', a.orders, 3 * 3600, 'escort');
  ok(serialize(a) === serialize(b));
});

test('engagement planner gives options with closing speeds and a budget', () => {
  const w = newEscort(1); run(w, 3600);
  const h = w.ships.find((s) => s.name === 'Halyard')!;
  const c = w.ships.find((s) => s.cls === 'Cutter')!;
  const tr = w.tracks.B[String(c.id)];
  ok(!!tr, 'cutter tracked');
  const kick = engagementPlan(w, h, tr, 'pass', 0, 'kick');
  const fus = engagementPlan(w, h, tr, 'standoff', 5e5, 'transit');
  ok(kick.options.length >= 8 && kick.budget > 0);
  ok(kick.options.every((o) => o.dv >= 0 && o.closing >= 0));
  // Δv falls as the encounter is pushed later (a slower, cheaper arc)
  ok(kick.options[kick.options.length - 1].dv < kick.options[0].dv, 'cheaper later');
  ok([...kick.options, ...fus.options].some((o) => o.ok), `a feasible option: ${kick.options.map((o) => o.dv.toFixed(0)).join(',')} / ${fus.options.map((o) => o.dv.toFixed(0) + (o.ok ? '+' : '')).join(',')}`);
});

test('turn-based time stops on an interrupt and otherwise runs to the end of the turn', () => {
  const msgs: OutMsg[] = [];
  const e = new Engine((m) => msgs.push(m));
  e.handle({ type: 'new', seed: 1, player: 'B', scenario: 'escort' });
  e.handle({ type: 'advance', seconds: 6 * 3600 });
  for (let i = 0; i < 2000 && e.advanceTo != null; i++) e.tick(30);
  const stop = msgs.find((m) => m.type === 'stopped') as Extract<OutMsg, { type: 'stopped' }> | undefined;
  ok(!!stop, 'a stopped message');
  ok(stop!.t < 6 * 3600 && stop!.why !== 'Turn complete', `interrupted early: ${stop!.why} at ${stop!.t}`);
  e.handle({ type: 'irq', settings: { contact: false, launch: false, hit: false, arrival: false, event: false } });
  const t0 = e.w!.t;
  e.handle({ type: 'advance', seconds: 300 });
  for (let i = 0; i < 2000 && e.advanceTo != null; i++) e.tick(30);
  ok(e.w!.t >= t0 + 300, 'ran the full turn with interrupts off');
});

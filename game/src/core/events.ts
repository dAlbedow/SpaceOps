import { railState } from './bodies';
import { Rng } from './rng';
import { World } from './world';

/** Fog and friction events. */
export function eventsTick(w: World, rng: Rng): void {
  for (const e of w.events) {
    if (e.done || w.t < e.t) continue;
    e.done = true;
    if (e.kind === 'fault') {
      const pk = w.ships.filter((s) => s.side === 'B' && s.alive && s.role === 'picket');
      if (pk.length) { const s = pk[rng.int(pk.length)]; s.sub.sensors = 0.35; w.log.push({ t: w.t, side: 'B', msg: `${s.name}: telescope cryocooler fault, sensors degraded`, kind: 'warn' }); }
    } else if (e.kind === 'false') {
      const [p, v] = railState({ kind: 'lpoint', point: 'L1', offset: [3.5e7, -2.8e7, 0] }, w.t);
      w.decoys.push({ id: w.nextId++, side: 'R', parent: 0, mimics: 'Kestrel', p, v: [v[0] - 300, v[1] + 200, 0], die: w.t + 12 * 3600, sig: 3e6, alive: true });
    }
  }
}


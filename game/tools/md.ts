import { newWorld } from '../src/core/scenario';
import { railState, moonPos } from '../src/core/bodies';
import { lambert, propagate } from '../src/core/lambert';
import { refState } from '../src/core/pilot';
import { dist } from '../src/core/vec';
const w = newWorld(3, 'B', 'screen');
const term = w.structs.find(s => s.kind === 'terminal')!, depot = w.structs.find(s => s.kind === 'depot')!;
for (const t0h of [14, 15, 16]) for (const k of [18, 17, 16]) {
  const t0 = t0h * 3600, tof = 9 * 3600;
  w.t = t0;
  const off: [number, number, number] = [2.0e7 + (k % 4) * 1.5e6, ((k % 3) - 1) * 4e6, 0];
  const goal = refState(w, { kind: 'ent', id: depot.id, offset: off }, 'R', t0 + tof)!;
  const [p0, v0] = railState(term.rail, t0);
  const m = moonPos(t0); const up = [(p0[0]-m[0])/1737.4e3, (p0[1]-m[1])/1737.4e3, 0]; const d = [goal.p[0]-p0[0], goal.p[1]-p0[1], 0]; const D = Math.hypot(d[0], d[1]);
  const guess: [number,number,number] = [v0[0] + up[0]*2300 + d[0]/D*D/tof, v0[1] + up[1]*2300 + d[1]/D*D/tof, 0];
  const sol = lambert(p0, goal.p, t0, tof, guess, 5e4);
  let x = p0, u = sol.v0, mn = 1e18;
  for (let i = 0; i < 300; i++) { [x, u] = propagate(x, u, t0 + i * tof / 300, tof / 300, 30); mn = Math.min(mn, dist(x, moonPos(t0 + (i + 1) * tof / 300))); }
  const dvRel = Math.hypot(sol.v0[0] - v0[0], sol.v0[1] - v0[1]);
  console.log(t0h, k, 'ok', sol.ok, 'miss', (sol.miss/1e3).toFixed(1), 'km launch', dvRel.toFixed(0), 'm/s  minMoon', ((mn - 1737.4e3)/1e3).toFixed(0), 'km alt');
}

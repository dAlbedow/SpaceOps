import { newWorld } from '../src/core/scenario';
import { step, makeShip, command } from '../src/core/sim';
import { DESIGNS } from '../src/core/components';
import { dist, norm, sub } from '../src/core/vec';
import { lpoint } from '../src/core/bodies';
const mtype = process.argv[2] || 'sparrow';
const range = Number(process.argv[3] || 1.5e7);
const w = newWorld(5, 'B', 'screen');
w.ships = []; w.flags.mdLeft = 0; w.events = [];
const [p, v] = lpoint('L1', 0);
const tgt = makeShip(w, DESIGNS.Halyard, 'B', 'Target', [p[0] - 2e6, p[1], 0], v, 'picket');
tgt.order = { type: 'coast' }; for (const ws of tgt.weapons) ws.hp = 0; // no PD
const sh = makeShip(w, DESIGNS[mtype === 'lance' ? 'Halyard' : 'Kestrel'], mtype === 'lance' ? 'R' : 'R', 'Shooter', [p[0] - 2e6 + range, p[1] + range*0.3, 0], v, 'picket');
sh.order = { type: 'coast' }; sh.lidar = true;
if (mtype === 'lance') sh.weapons = sh.weapons.filter(x => x.def.kind === 'missiles');
let launched = false; let last = -1;
while (w.t < 6 * 3600) { w.over = false;
  step(w);
  const tr = w.tracks.R[String(tgt.id)];
  if (!launched && tr && tr.q >= 2) { console.log('track q', tr.q, 'err', tr.err.toFixed(0)); console.log(command(w, 'R', { c: 'salvo', ship: sh.id, target: tgt.id, count: 6 }, false)); launched = true; }
  const m = w.missiles[0];
  if (m && Math.floor(w.t / 120) !== last) { last = Math.floor(w.t / 120); console.log(`t=${w.t.toFixed(0)} n=${w.missiles.length} r=${(dist(m.p, tgt.p)/1e3).toFixed(1)}km dv=${m.dv.toFixed(0)} seeker=${m.seeker} vrel=${norm(sub(m.v,tgt.v)).toFixed(0)} dt=${w.dt}`); }
  if (launched && w.missiles.length === 0) break;
}
console.log(w.stats, 'target structure', tgt.structure.toFixed(1), '/', tgt.structureMax.toFixed(1), JSON.stringify(tgt.sub));
console.log(w.log.slice(-8).map(l=>l.msg).join('\n'));

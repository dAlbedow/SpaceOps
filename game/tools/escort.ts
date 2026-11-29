import { newEscort } from '../src/core/scenario';
import { step, command } from '../src/core/sim';
import { dist } from '../src/core/vec';
const mode = process.argv[2] || 'doctrine'; // doctrine | passive
for (const seed of [1, 2, 3, 4]) {
  const w = newEscort(seed);
  const h = w.ships.find((s) => s.name === 'Halyard')!;
  if (mode === 'alone') { h.alive = false; }
  if (mode === 'passive') { command(w, 'B', { c: 'order', ship: h.id, order: { type: 'coast' } }); command(w, 'B', { c: 'roe', ship: h.id, roe: 'hold' }); }
  let last = -1;
  while (!w.over && w.t < 13 * 3600) {
    step(w);
    const k = Math.floor(w.t / 1800);
    if (seed === 1 && k !== last) { last = k; const fr = w.ships.find(s => s.name.startsWith('Marigold'))!, c = w.ships.find(s => s.cls === 'Cutter')!; const tr = w.tracks.B[String(c.id)];
      const cc = w.ships.find(s => s.cls === 'Cutter')!; console.log(`  v=${Math.hypot(cc.v[0]-fr.v[0],cc.v[1]-fr.v[1]).toFixed(0)} kick=${(cc.kickProp/1e3).toFixed(1)} fus=${(cc.fusionProp/1e3).toFixed(1)} thr=${cc.thrusting} t=${(w.t/3600).toFixed(1)} cut=${c.alive?c.phase:'dead'} d(cut,fr)=${(dist(c.p,fr.p)/1e3).toFixed(0)}km d(H,fr)=${(dist(h.p,fr.p)/1e3).toFixed(0)}km d(fr,L1)=${(dist(fr.p, w.structs[0].p)/1e3).toFixed(0)}km track=${tr?tr.ident+'/q'+tr.q+'/'+tr.cls:'-'} H=${h.phase}/${h.order.type==='doctrine'?h.auto.type:h.order.type}`); }
  }
  console.log(mode, seed, w.result, '| log:', w.log.filter(l => l.kind !== 'info').map(l => `${(l.t/3600).toFixed(1)} ${l.msg}`).slice(-6).join(' / '));
}

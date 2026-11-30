import { newWorld } from '../src/core/scenario';
import { step } from '../src/core/sim';
import { dist } from '../src/core/vec';
const w = newWorld(1, 'B', 'shadow');
const s = w.ships.find(x => x.name.includes('Kaiping'))!;
let last = -1;
while (!w.over && w.t < 30*3600) {
  step(w);
  const k = Math.floor(w.t / 3600);
  if (k !== last) { last = k;
    const T = Object.values(w.tracks.R).filter(t => t.kind === 'ship').map(t => { const tr = w.ships.find(x=>x.id===t.id)!; return `${tr.name}:${t.ident}/q${t.q}/err${(t.err/1e3).toFixed(0)}km/d${(dist(t.p,s.p)/1e6).toFixed(0)}Mm`; }).join(' ');
    console.log(`H${k} ${s.alive?'':'DEAD'} ph=${s.phase} lidar=${s.lidar} nextSalvo=${(s.nextSalvo/3600).toFixed(1)} sched=${w.sched.length} | ${T}`);
  }
}
console.log(w.log.filter(l=>l.kind==='event').map(l=>`${(l.t/3600).toFixed(1)} ${l.msg}`).join('\n'));

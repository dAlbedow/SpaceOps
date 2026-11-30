import { newWorld, CoaId } from '../src/core/scenario';
import { step } from '../src/core/sim';
import { lpoint } from '../src/core/bodies';
import { dist } from '../src/core/vec';
const coa = (process.argv[2] || 'screen') as CoaId;
const seed = Number(process.argv[3] || 1);
const verbose = process.argv.includes('-v');
const w = newWorld(seed, 'B', coa);
const t0 = performance.now(); let steps = 0; let lastH = -1;
while (!w.over && steps < 3e6) {
  step(w); steps++;
  const h = Math.floor(w.t / 3600);
  if (h !== lastH && (verbose || h % 4 === 0)) {
    lastH = h;
    const L1 = lpoint('L1', w.t)[0];
    const sh = w.ships.filter(s => s.alive && s.side !== 'N').map(s => `${s.name.split(' ').pop()}:${(dist(s.p, L1)/1e6).toFixed(0)}Mm${s.thrusting?'*':''}${s.phase?'/'+s.phase:''}`).join(' ');
    console.log(`H+${h} dt=${w.dt} tracksB=${Object.keys(w.tracks.B).length} m=${w.missiles.length} | ${sh}`);
  }
}
console.log(`steps ${steps} in ${((performance.now() - t0) / 1000).toFixed(1)} s; t=${(w.t/3600).toFixed(1)} h`);
console.log(w.result);
for (const l of w.log.filter(l => l.kind !== 'info' || verbose).slice(-60)) console.log(`  ${(l.t/3600).toFixed(2)}h [${l.side}] ${l.msg}`);
console.log(w.score.detail.slice(-15).map(d => `${(d.t/3600).toFixed(1)} ${d.side} ${d.pts} ${d.why}`).join('\n'));
const kinds: Record<string, number> = {};
for (const l of w.log) { const k = l.msg.replace(/[0-9.]+/g,'#').replace(/(Ridgeback|Kestrel|Mote|Halyard|Lanyard|Constellation|Resolute|Bowline|Picket) ?\w*/g,'X').slice(0,60); kinds[k]=(kinds[k]||0)+1; }
console.log(Object.entries(kinds).sort((a,b)=>b[1]-a[1]).slice(0,25).map(([k,v])=>`${v}\t${k}`).join('\n'));
console.log(Object.entries(w.stats).sort().map(([k,v])=>`${k}=${Math.round(v)}`).join('  '));

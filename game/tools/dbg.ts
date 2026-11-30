import { newWorld } from '../src/core/scenario';
import { step } from '../src/core/sim';
import { moonPos, lpoint } from '../src/core/bodies';
import { dist, norm, sub } from '../src/core/vec';
const w = newWorld(1, 'B', 'shadow');
const s = w.ships.find(x => x.name.includes('Huaiyang'))!;
console.log('goT', (s.goT!/3600).toFixed(2));
let last = -1;
while (!w.over && s.alive) {
  step(w);
  const k = Math.floor(w.t / 1800);
  if (k !== last) { last = k;
    const m = moonPos(w.t);
    console.log(`t=${(w.t/3600).toFixed(1)} ph=${s.phase} ord=${s.auto.type} dMoon=${(dist(s.p,m)/1e3).toFixed(0)}km vrelMoon=${(norm(sub(s.v,[0,0,0]))/1e3).toFixed(2)} dL1=${(dist(s.p, lpoint('L1',w.t)[0])/1e3).toFixed(0)} kick=${(s.kickProp/1e3).toFixed(0)}t thr=${s.thrusting} avoid=${s.avoidUntil && s.avoidUntil>w.t?1:0} rad=${s.radiators} heat=${(s.heat/s.design.sinkJ).toFixed(2)}`);
  }
}
console.log('end', w.t/3600, s.alive);

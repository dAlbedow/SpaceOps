import { newWorld } from '../src/core/scenario';
import { step } from '../src/core/sim';
const w = newWorld(3, 'B', 'screen');
while (!w.over) step(w);
const bins: Record<string, number> = {};
for (const l of w.log) if (/burned|flak killed|killed an inbound/.test(l.msg)) { const k = (Math.floor(l.t / 300) * 5 / 60).toFixed(2); bins[k] = (bins[k] || 0) + 1; }
console.log(bins);
const ev = w.log.filter(l => l.kind === 'event' || /launched/.test(l.msg)).slice(0, 40).map(l => `${(l.t/3600).toFixed(2)} ${l.msg}`);
console.log(ev.join('\n'));
const km = w.log.filter(l => /burned/.test(l.msg)).map(l => Number(l.msg.match(/at ([0-9]+) km/)![1]));
km.sort((a,b)=>a-b); console.log('kill km quantiles', km[0], km[Math.floor(km.length*0.25)], km[Math.floor(km.length*0.5)], km[Math.floor(km.length*0.75)], km[km.length-1]);

// Headless balance runs: node tourney.mjs <coa|all> <seedFrom> <seedTo>
import { newWorld, CoaId } from '../src/core/scenario';
import { step } from '../src/core/sim';
const coas = (process.argv[2] === 'all' ? ['screen', 'shadow', 'mimic'] : [process.argv[2]]) as CoaId[];
const a = Number(process.argv[3] || 1), b = Number(process.argv[4] || 4);
for (const coa of coas) for (let seed = a; seed <= b; seed++) {
  const w = newWorld(seed, 'B', coa);
  if (process.env.AO) w.flags.ao = 1;
  const t0 = performance.now(); let n = 0;
  while (!w.over && n < 4e6) { step(w); n++; }
  const lost = (side: string) => w.ships.filter((s) => s.side === side && !s.alive).map((s) => s.cls[0]).join('');
  const st = w.stats; const k = (x: string) => Math.round(st[x] ?? 0);
  console.log(JSON.stringify({ coa, seed, res: w.result.split(' (')[0], B: w.score.B, R: w.score.R, h: +(w.t / 3600).toFixed(1), lostB: lost('B'), lostR: lost('R'), launchB: k('launch:B:lance'), launchR: k('launch:R:sparrow') + k('launch:R:lance'), pdB: k('pdLaser:B') + k('flak:B'), pdR: k('pdLaser:R') + k('flak:R'), hitsR: k('htk:R') + k('frag:R'), hitsB: k('htk:B'), laserPtsB: k('laserPts:B'), laserPtsR: k('laserPts:R'), roe: w.score.detail.filter(d => d.why.startsWith('ROE')).length, neutral: w.score.detail.filter(d => /neutral|no-strike/i.test(d.why)).length, sec: +((performance.now() - t0) / 1000).toFixed(1) }));
}

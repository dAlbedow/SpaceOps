// v0.4 gate: Atlantic plays Lagrange Watch without emitting (no lidar, no transponder).
// node tools/silent.mjs <coa|all> <seedFrom> <seedTo> [posture]
import { newWorld, CoaId } from '../src/core/scenario';
import { step, command } from '../src/core/sim';
const coas = (process.argv[2] === 'all' ? ['screen', 'shadow', 'mimic'] : [process.argv[2]]) as CoaId[];
const a = Number(process.argv[3] || 1), b = Number(process.argv[4] || 3);
const posture = (process.argv[5] || 'quiet') as 'quiet' | 'dark';
for (const coa of coas) for (let seed = a; seed <= b; seed++) {
  const w = newWorld(seed, 'B', coa);
  for (const s of w.ships) if (s.side === 'B') {
    command(w, 'B', { c: 'posture', ship: s.id, posture });
    command(w, 'B', { c: 'rules', ship: s.id, missile: false, hit: false });
    command(w, 'B', { c: 'emcon', ship: s.id, transponder: false });
  }
  let n = 0, lidarS = 0, xpdrS = 0;
  while (!w.over && n < 4e6) {
    const dt = step(w); n++;
    for (const s of w.ships) if (s.side === 'B' && s.alive) { if (s.lidar) lidarS += dt; if (s.transponder) xpdrS += dt; }
  }
  const lost = (side: string) => w.ships.filter((s) => s.side === side && !s.alive).map((s) => s.cls[0]).join('');
  console.log(JSON.stringify({ coa, seed, posture, res: w.result.split(' (')[0], B: w.score.B, R: w.score.R, h: +(w.t / 3600).toFixed(1), lostB: lost('B'), lostR: lost('R'), lidarS, xpdrS }));
}

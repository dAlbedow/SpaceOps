// Headless Trojan Gate runs: node tf.mjs <seedFrom> <seedTo> [verbose]
import { newTaskForce } from '../src/core/scenario';
import { step } from '../src/core/sim';
import { dist } from '../src/core/vec';
const a = Number(process.argv[2] || 1), b = Number(process.argv[3] || a), verbose = process.argv[4] === 'v';
for (let seed = a; seed <= b; seed++) {
  const w = newTaskForce(seed);
  const t0 = performance.now(); let n = 0, lastH = -1;
  const relay = w.structs[0];
  while (!w.over && n < 6e6) {
    step(w); n++;
    const h = Math.floor(w.t / 3600);
    if (verbose && h !== lastH && h % 2 === 0) {
      lastH = h;
      const side = (sd: string) => w.ships.filter((s) => s.side === sd && s.alive);
      const dB = Math.min(...side('B').map((s) => dist(s.p, relay.p))) / 1e3, dR = Math.min(...side('R').map((s) => dist(s.p, relay.p))) / 1e3;
      console.log(`  H+${h} B ${side('B').length} R ${side('R').length} | nearest to relay B ${dB.toFixed(0)} km R ${dR.toFixed(0)} km | msl ${w.missiles.length} | ${w.score.B}:${w.score.R} | phases ${[...new Set(side('B').map((s) => s.phase))].join(',')} / ${[...new Set(side('R').map((s) => s.phase))].join(',')}`);
    }
  }
  const st = w.stats, k = (x: string) => Math.round(st[x] ?? 0);
  const lost = (sd: string) => w.ships.filter((s) => s.side === sd && !s.alive).map((s) => s.cls[0]).join('');
  const launches = Object.entries(st).filter(([x]) => x.startsWith('launch:')).map(([x, v]) => `${x.slice(7)}=${v}`).join(' ');
  console.log(JSON.stringify({ seed, res: w.result.slice(0, 90), h: +(w.t / 3600).toFixed(1), lostB: lost('B'), lostR: lost('R'), launches, htkB: k('htk:B'), htkR: k('htk:R'), fragB: k('frag:B'), fragR: k('frag:R'), pdB: k('pdLaser:B') + k('flak:B'), pdR: k('pdLaser:R') + k('flak:R'), ctl: w.control, roe: w.score.detail.filter((d) => /ROE|neutral|no-strike/i.test(d.why)).length, sec: +((performance.now() - t0) / 1000).toFixed(1) }));
}

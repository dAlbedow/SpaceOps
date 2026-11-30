// Slow: headless AI-vs-AI balance across the three hidden plans. Run with: npm run tournament
import { newWorld, CoaId } from '../src/core/scenario';
import { step } from '../src/core/sim';
import { cases, ok, test } from './harness';
export const __cases = cases;
const res: Record<string, number> = { B: 0, R: 0, D: 0 };
for (const coa of ['screen', 'shadow', 'mimic'] as CoaId[]) for (const seed of [1, 2, 3]) {
  test(`${coa} seed ${seed} runs to the end`, () => {
    const w = newWorld(seed, 'B', coa);
    let n = 0;
    while (!w.over && n++ < 4e6) step(w);
    ok(w.over, 'did not finish');
    for (const s of w.ships) ok(s.p.every(Number.isFinite), `${s.name} position not finite`);
    res[w.result.startsWith('Atlantic') ? 'B' : w.result.startsWith('Meridian') ? 'R' : 'D']++;
    console.log(`       ${coa} ${seed}: ${w.result}`);
  });
}
test('both sides can win', () => { console.log('       totals', res); ok(res.B > 0 && res.R > 0); });

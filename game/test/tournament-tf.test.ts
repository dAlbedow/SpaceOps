import { newTaskForce } from '../src/core/scenario';
import { step } from '../src/core/sim';
import { cases, ok, test } from './harness';
export const __cases = cases;
// Slow (minutes): run with `node scripts/test.mjs --only tournament-tf`.
const tally = { B: 0, R: 0, D: 0 };
for (const seed of [2, 3]) test(`Trojan Gate seed ${seed} runs to the end`, () => {
  const w = newTaskForce(seed);
  let n = 0;
  while (!w.over && n++ < 6e6) step(w);
  ok(w.over, 'finished');
  console.log(`       seed ${seed}: ${w.result}`);
  if (w.result.startsWith('Atlantic')) tally.B++; else if (w.result.startsWith('Meridian')) tally.R++; else tally.D++;
});
test('Trojan Gate: both task forces can win', () => { console.log('       totals', tally); ok(tally.B > 0 && tally.R > 0, JSON.stringify(tally)); });

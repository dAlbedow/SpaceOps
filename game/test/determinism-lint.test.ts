// The simulation core must not call engine-dependent Math functions (see src/core/dmath.ts).
import { cases, ok, test } from './harness';
export const __cases = cases;
declare const __CORE_SOURCES__: Record<string, string>;
test('core uses only deterministic maths', () => {
  const bad = /Math\.(sin|cos|tan|atan|atan2|exp|log|pow|hypot|cbrt|asin|acos|sinh|cosh|tanh|expm1|log1p|log2|log10|random)\b/;
  for (const [f, src] of Object.entries(__CORE_SOURCES__)) {
    if (f === 'dmath.ts') continue;
    const lines = src.split('\n');
    lines.forEach((l, i) => ok(!bad.test(l) || l.trim().startsWith('*') || l.trim().startsWith('//'), `${f}:${i + 1} uses ${l.match(bad)?.[0]}`));
  }
  ok(Object.keys(__CORE_SOURCES__).length > 8, 'sources loaded');
});

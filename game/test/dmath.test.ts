import * as D from '../src/core/dmath';
import { Rng } from '../src/core/rng';
import { cases, close, ok, test } from './harness';
export const __cases = cases;

const rng = new Rng(42);
const N = 20000;
function sweep(name: string, f: (x: number) => number, g: (x: number) => number, gen: () => number, rel: number, absTol = 0) {
  test(`${name} matches Math.* (${N} samples)`, () => {
    let worst = 0;
    for (let i = 0; i < N; i++) {
      const x = gen();
      const a = f(x), b = g(x);
      const err = Math.abs(a - b) / Math.max(Math.abs(b), absTol / rel || 1e-300);
      if (err > worst) worst = err;
      close(a, b, rel, absTol, `${name}(${x})`);
    }
    ok(worst < rel);
  });
}
sweep('sin', D.sin, Math.sin, () => rng.range(-50, 50), 1e-15, 1e-16);
sweep('cos', D.cos, Math.cos, () => rng.range(-50, 50), 1e-15, 1e-16);
sweep('atan', D.atan, Math.atan, () => rng.range(-1e3, 1e3) * rng.next(), 1e-15);
sweep('atan2', (x) => D.atan2(x, 1.7 - x), (x) => Math.atan2(x, 1.7 - x), () => rng.range(-10, 10), 1e-15, 1e-16);
sweep('exp', D.exp, Math.exp, () => rng.range(-700, 700), 1e-15);
sweep('log', D.log, Math.log, () => D.exp(rng.range(-700, 700)), 1e-15, 1e-16);
sweep('pow', (x) => D.pow(x, 0.37), (x) => Math.pow(x, 0.37), () => rng.range(1e-6, 1e6), 1e-14);
test('erf and ndtr reference values', () => {
  close(D.erf(0.5), 0.5204998778130465, 1e-14);
  close(D.erf(1.5), 0.9661051464753108, 1e-14);
  close(D.erf(3), 0.9999779095030014, 1e-14);
  close(D.ndtr(-2), 0.022750131948179195, 1e-13);
  close(D.ndtr(-6), 9.865876450376946e-10, 1e-12);
  close(D.ndtr(1.959963984540054), 0.975, 1e-13);
});
test('wrapPi stays in (-pi, pi]', () => {
  for (let i = 0; i < 1000; i++) { const a = D.wrapPi(rng.range(-100, 100)); ok(a > -Math.PI - 1e-15 && a <= Math.PI + 1e-15); }
});
test('rng is reproducible and serialisable', () => {
  const a = new Rng(7), b = new Rng(7);
  for (let i = 0; i < 100; i++) a.next();
  for (let i = 0; i < 100; i++) b.next();
  for (let i = 0; i < 50; i++) ok(a.next() === b.next());
  const d1 = new Rng(99), d2 = new Rng(d1.state());
  for (let i = 0; i < 100; i++) ok(d1.next() === d2.next());
});

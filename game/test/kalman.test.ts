import { kfInit, kfUpdate, kfErr, measCov, KF } from '../src/core/kalman';
import { Rng } from '../src/core/rng';
import { cases, ok, test } from './harness';
export const __cases = cases;

function run(observers: [number, number][], steps: number, seed: number): { k: KF; truth: [number, number, number, number] } {
  const rng = new Rng(seed);
  let tx = 3e7, ty = 1e7; const vx = -800, vy = 300;
  let k: KF | undefined;
  for (let i = 0; i < steps; i++) {
    const t = i * 10;
    const px = tx + vx * t, py = ty + vy * t;
    for (const [ox, oy] of observers) {
      const dx = px - ox, dy = py - oy, r = Math.sqrt(dx * dx + dy * dy), ux = dx / r, uy = dy / r;
      const sR = 0.5 * r, sP = 50e-6 * r;
      const R = measCov(ux, uy, sR, sP);
      const n1 = rng.normal() * sR, n2 = rng.normal() * sP;
      const z: [number, number] = [px + ux * n1 - uy * n2, py + uy * n1 + ux * n2];
      if (!k) k = kfInit(z, R, t, 3e3, 0.4); else kfUpdate(k, z, R, t);
    }
  }
  const t = (steps - 1) * 10;
  return { k: k!, truth: [tx + vx * t, ty + vy * t, vx, vy] };
}

test('Kalman: two observers triangulate a passive track to fire-control quality', () => {
  const { k, truth } = run([[0, 0], [0, 6e7]], 200, 1);
  const e = Math.hypot(k.x[0] - truth[0], k.x[1] - truth[1]);
  ok(kfErr(k) < 5e3, `sigma ${kfErr(k)}`);
  ok(e < 4 * kfErr(k), `error ${e} vs sigma ${kfErr(k)}`);
  ok(Math.hypot(k.x[2] - truth[2], k.x[3] - truth[3]) < 20, 'velocity estimated');
});

test('Kalman: one passive observer cannot range a target (bearing only)', () => {
  const { k } = run([[0, 0]], 200, 2);
  ok(kfErr(k) > 5e5, `a lone passive sensor should stay ambiguous in range, sigma ${kfErr(k)}`);
});

test('Kalman: covariance is consistent (mean NEES near 2 over many runs)', () => {
  let s = 0; const N = 60;
  for (let i = 0; i < N; i++) {
    const { k, truth } = run([[0, 0], [2e7, 5e7]], 60, 100 + i);
    const ex = truth[0] - k.x[0], ey = truth[1] - k.x[1];
    const a = k.P[0], b = k.P[1], c = k.P[5], det = a * c - b * b;
    s += (c * ex * ex - 2 * b * ex * ey + a * ey * ey) / det;
  }
  const nees = s / N;
  ok(nees > 1.2 && nees < 3.2, `NEES ${nees.toFixed(2)}`);
});

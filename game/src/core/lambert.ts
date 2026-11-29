/**
 * Lambert problem in the real Earth-Moon field, solved by shooting: find the departure
 * velocity that carries an object from p0 at t0 to pT at t0 + T under Earth and Moon gravity.
 * Newton iteration with a finite-difference Jacobian on RK4 propagations. Two-body Lambert
 * would miss the Moon's pull, which dominates near L1 and L2.
 */
import { gravity } from './bodies';
import { hypot } from './dmath';
import { V3, add, scale, sub, norm } from './vec';

export function propagate(p: V3, v: V3, t0: number, T: number, h = 60): [V3, V3] {
  const n = Math.max(1, Math.ceil(T / h));
  const dt = T / n;
  let x = p, u = v, t = t0;
  for (let i = 0; i < n; i++) {
    const k1v = gravity(x, t), k1p = u;
    const x2 = add(x, scale(k1p, dt / 2)), u2 = add(u, scale(k1v, dt / 2));
    const k2v = gravity(x2, t + dt / 2), k2p = u2;
    const x3 = add(x, scale(k2p, dt / 2)), u3 = add(u, scale(k2v, dt / 2));
    const k3v = gravity(x3, t + dt / 2), k3p = u3;
    const x4 = add(x, scale(k3p, dt)), u4 = add(u, scale(k3v, dt));
    const k4v = gravity(x4, t + dt), k4p = u4;
    x = add(x, scale(add(add(k1p, scale(k2p, 2)), add(scale(k3p, 2), k4p)), dt / 6));
    u = add(u, scale(add(add(k1v, scale(k2v, 2)), add(scale(k3v, 2), k4v)), dt / 6));
    t += dt;
  }
  return [x, u];
}

/** Sampled trajectory for display (positions every step). */
export function trajectory(p: V3, v: V3, t0: number, T: number, samples = 120): { t: number; p: V3 }[] {
  const out = [{ t: t0, p }];
  let x = p, u = v;
  const dt = T / samples;
  for (let i = 1; i <= samples; i++) {
    [x, u] = propagate(x, u, t0 + (i - 1) * dt, dt, Math.min(60, dt));
    out.push({ t: t0 + i * dt, p: x });
  }
  return out;
}

export interface LambertResult { v0: V3; vT: V3; miss: number; iters: number; ok: boolean }

/** Solve for the departure velocity (planar: z kept at 0 for v0.x, D2). */
export function lambert(p0: V3, pT: V3, t0: number, T: number, guess?: V3, tol = 100): LambertResult {
  const h = Math.min(120, Math.max(5, T / 300));
  let v: V3 = guess ?? scale(sub(pT, p0), 1 / T);
  let best: LambertResult = { v0: v, vT: [0, 0, 0], miss: Infinity, iters: 0, ok: false };
  for (let it = 0; it < 30; it++) {
    const [x, u] = propagate(p0, v, t0, T, h);
    const e = sub(x, pT);
    const miss = norm(e);
    if (miss < best.miss) best = { v0: v, vT: u, miss, iters: it, ok: miss < tol };
    if (miss < tol) return best;
    const dv = Math.max(1e-3, norm(v) * 1e-6);
    const [xa] = propagate(p0, [v[0] + dv, v[1], v[2]], t0, T, h);
    const [xb] = propagate(p0, [v[0], v[1] + dv, v[2]], t0, T, h);
    const a = (xa[0] - x[0]) / dv, c = (xa[1] - x[1]) / dv;
    const b = (xb[0] - x[0]) / dv, d = (xb[1] - x[1]) / dv;
    const det = a * d - b * c;
    if (Math.abs(det) < 1e-12) break;
    let sx = (d * e[0] - b * e[1]) / det;
    let sy = (-c * e[0] + a * e[1]) / det;
    // damp large steps (strongly non-linear near the Moon)
    const step = hypot(sx, sy), lim = Math.max(50, norm(v) * 0.5);
    if (step > lim) { sx *= lim / step; sy *= lim / step; }
    v = [v[0] - sx, v[1] - sy, 0];
  }
  return best;
}

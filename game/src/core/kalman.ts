/**
 * Constant-velocity Kalman filter for tracks (planar), ported from the M0 prototype
 * (proto/spaceops/sensing.py, class Track). State [x, y, vx, vy]; continuous white-noise
 * acceleration with spectral density q^2; position measurements whose covariance is long along
 * the line of sight (range uncertainty) and narrow across it (angle times range). Fusing two
 * observers at different bearings therefore triangulates without any special case.
 */
import { sqrt, atan2 } from './dmath';

export interface KF { x: number[]; P: number[]; t: number; n: number; q: number }

/** Measurement covariance [a, b, c] = [[a, b], [b, c]] for an observer looking along unit u. */
export function measCov(ux: number, uy: number, sigR: number, sigPerp: number): [number, number, number] {
  const r2 = sigR * sigR, p2 = sigPerp * sigPerp;
  return [r2 * ux * ux + p2 * uy * uy, (r2 - p2) * ux * uy, r2 * uy * uy + p2 * ux * ux];
}

export function kfInit(z: [number, number], R: [number, number, number], t: number, velSigma: number, q: number): KF {
  const v2 = velSigma * velSigma;
  return { x: [z[0], z[1], 0, 0], P: [R[0], R[1], 0, 0, R[1], R[2], 0, 0, 0, 0, v2, 0, 0, 0, 0, v2], t, n: 1, q };
}

const I = (r: number, c: number) => r * 4 + c;

export function kfPredict(k: KF, t: number): void {
  const dt = t - k.t;
  if (dt <= 0) return;
  const [x, y, vx, vy] = k.x;
  k.x = [x + vx * dt, y + vy * dt, vx, vy];
  // P = F P F^T + Q, F = [[I, dt I], [0, I]]
  const P = k.P, N = new Array(16).fill(0);
  for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) {
    // (F P)[r][c]
    N[I(r, c)] = P[I(r, c)] + (r < 2 ? dt * P[I(r + 2, c)] : 0);
  }
  const M = new Array(16).fill(0);
  for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) M[I(r, c)] = N[I(r, c)] + (c < 2 ? dt * N[I(r, c + 2)] : 0);
  const q2 = k.q * k.q, a = (dt * dt * dt) / 3 * q2, b = (dt * dt) / 2 * q2, d = dt * q2;
  M[I(0, 0)] += a; M[I(1, 1)] += a;
  M[I(0, 2)] += b; M[I(2, 0)] += b; M[I(1, 3)] += b; M[I(3, 1)] += b;
  M[I(2, 2)] += d; M[I(3, 3)] += d;
  k.P = M; k.t = t;
}

/** Position update (Joseph form). */
export function kfUpdate(k: KF, z: [number, number], R: [number, number, number], t: number): void {
  kfPredict(k, t);
  const P = k.P;
  // S = H P H^T + R (2x2), H selects position
  const s00 = P[I(0, 0)] + R[0], s01 = P[I(0, 1)] + R[1], s11 = P[I(1, 1)] + R[2];
  const det = s00 * s11 - s01 * s01;
  if (!(det > 0)) return;
  const i00 = s11 / det, i01 = -s01 / det, i11 = s00 / det;
  // K = P H^T S^-1 (4x2)
  const K: number[] = [];
  for (let r = 0; r < 4; r++) {
    const p0 = P[I(r, 0)], p1 = P[I(r, 1)];
    K.push(p0 * i00 + p1 * i01, p0 * i01 + p1 * i11);
  }
  const y0 = z[0] - k.x[0], y1 = z[1] - k.x[1];
  for (let r = 0; r < 4; r++) k.x[r] += K[2 * r] * y0 + K[2 * r + 1] * y1;
  // A = I - K H ; P = A P A^T + K R K^T
  const A = new Array(16).fill(0);
  for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) A[I(r, c)] = (r === c ? 1 : 0) - (c === 0 ? K[2 * r] : c === 1 ? K[2 * r + 1] : 0);
  const AP = new Array(16).fill(0), N = new Array(16).fill(0);
  for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) { let s = 0; for (let m = 0; m < 4; m++) s += A[I(r, m)] * P[I(m, c)]; AP[I(r, c)] = s; }
  for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) {
    let s = 0; for (let m = 0; m < 4; m++) s += AP[I(r, m)] * A[I(c, m)];
    const kr0 = K[2 * r], kr1 = K[2 * r + 1], kc0 = K[2 * c], kc1 = K[2 * c + 1];
    s += kr0 * (R[0] * kc0 + R[1] * kc1) + kr1 * (R[1] * kc0 + R[2] * kc1);
    N[I(r, c)] = s;
  }
  // keep it symmetric against rounding
  for (let r = 0; r < 4; r++) for (let c = r + 1; c < 4; c++) { const m = 0.5 * (N[I(r, c)] + N[I(c, r)]); N[I(r, c)] = m; N[I(c, r)] = m; }
  k.P = N; k.n++;
}

/** Largest 1-sigma semi-axis of the position error ellipse (m). */
export function kfErr(k: KF): number {
  const a = k.P[I(0, 0)], b = k.P[I(0, 1)], c = k.P[I(1, 1)];
  const tr = 0.5 * (a + c), dd = sqrt(Math.max(0, 0.25 * (a - c) * (a - c) + b * b));
  return sqrt(Math.max(0, tr + dd));
}
/** Smallest semi-axis and orientation, for drawing the ellipse. */
export function kfEllipse(k: KF): [number, number, number] {
  const a = k.P[I(0, 0)], b = k.P[I(0, 1)], c = k.P[I(1, 1)];
  const tr = 0.5 * (a + c), dd = sqrt(Math.max(0, 0.25 * (a - c) * (a - c) + b * b));
  return [sqrt(Math.max(0, tr + dd)), sqrt(Math.max(0, tr - dd)), 0.5 * atan2(2 * b, a - c)];
}

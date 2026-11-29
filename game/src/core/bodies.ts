/**
 * Cislunar theatre: Earth at the origin of a non-rotating Earth-centred frame, the Moon on a
 * circular orbit (on rails), and gravity on free objects from both, including the indirect
 * term (the frame's own acceleration toward the Moon). Lagrange points are solved for this
 * exact model, so an object placed at L1 with the co-rotating velocity stays there (unstably).
 */
import { A_MOON, GM_EARTH, GM_MOON, R_EARTH, R_MOON, R_GEO } from './constants';
import { cos, sin, sqrt } from './dmath';
import { V3 } from './vec';

export const N_MOON = sqrt((GM_EARTH + GM_MOON) / (A_MOON * A_MOON * A_MOON)); // rad/s
export const MOON_PHASE0 = 0; // Moon on +x at t = 0
export const SUN_DIR: V3 = [cos(2.4), sin(2.4), 0]; // fixed over the 48 h scenario

export interface BodyDef { id: 'earth' | 'moon'; name: string; gm: number; r: number; clutter: number }
export const EARTH: BodyDef = { id: 'earth', name: 'Earth', gm: GM_EARTH, r: R_EARTH, clutter: 20 };
export const MOON: BodyDef = { id: 'moon', name: 'Moon', gm: GM_MOON, r: R_MOON, clutter: 8 };
export const BODIES = [EARTH, MOON];

export function moonAngle(t: number): number { return MOON_PHASE0 + N_MOON * t; }
export function moonPos(t: number): V3 { const a = moonAngle(t); return [A_MOON * cos(a), A_MOON * sin(a), 0]; }
export function moonVel(t: number): V3 { const a = moonAngle(t), v = A_MOON * N_MOON; return [-v * sin(a), v * cos(a), 0]; }
export function bodyPos(b: BodyDef, t: number): V3 { return b.id === 'earth' ? [0, 0, 0] : moonPos(t); }

/** Gravitational acceleration on a free object at p, time t (Earth + Moon + indirect term). */
export function gravity(p: V3, t: number, out: V3 = [0, 0, 0]): V3 {
  const m = moonPos(t);
  const re2 = p[0] * p[0] + p[1] * p[1] + p[2] * p[2];
  const ke = -GM_EARTH / (re2 * sqrt(re2));
  const dx = p[0] - m[0], dy = p[1] - m[1], dz = p[2] - m[2];
  const rm2 = dx * dx + dy * dy + dz * dz;
  const km = -GM_MOON / (rm2 * sqrt(rm2));
  const ki = -GM_MOON / (A_MOON * A_MOON * A_MOON);
  out[0] = ke * p[0] + km * dx + ki * m[0];
  out[1] = ke * p[1] + km * dy + ki * m[1];
  out[2] = ke * p[2] + km * dz + ki * m[2];
  return out;
}

/** Collinear Lagrange distance from Earth (fraction of A_MOON) by bisection. */
function collinear(kind: 1 | 2 | 3): number {
  const a = A_MOON, n2 = N_MOON * N_MOON;
  // radial acceleration in the co-rotating Earth frame must vanish: g_r(x) + n^2 x = 0
  const f = (x: number) => {
    const p: V3 = [x, 0, 0];
    return gravity(p, 0)[0] + n2 * x;
  };
  let lo: number, hi: number;
  if (kind === 1) { lo = 0.5 * a; hi = a - 2 * R_MOON; }
  else if (kind === 2) { lo = a + 2 * R_MOON; hi = 1.5 * a; }
  else { lo = -1.5 * a; hi = -0.5 * a; }
  let flo = f(lo);
  for (let i = 0; i < 200; i++) {
    const mid = 0.5 * (lo + hi), fm = f(mid);
    if ((fm < 0) === (flo < 0)) { lo = mid; flo = fm; } else hi = mid;
  }
  return 0.5 * (lo + hi) / a;
}
export const L1_FRAC = collinear(1);
export const L2_FRAC = collinear(2);
export const L3_FRAC = collinear(3);

export type LPoint = 'L1' | 'L2' | 'L3' | 'L4' | 'L5';
/** Position and velocity of a Lagrange point at time t (it co-rotates with the Moon). */
export function lpoint(k: LPoint, t: number): [V3, V3] {
  const th = moonAngle(t);
  let r: number, phi: number;
  switch (k) {
    case 'L1': r = L1_FRAC * A_MOON; phi = 0; break;
    case 'L2': r = L2_FRAC * A_MOON; phi = 0; break;
    case 'L3': r = L3_FRAC * A_MOON; phi = 0; break; // L3_FRAC < 0: opposite the Moon
    case 'L4': r = A_MOON; phi = Math.PI / 3; break;
    default: r = A_MOON; phi = -Math.PI / 3; break;
  }
  const a = th + phi;
  return [[r * cos(a), r * sin(a), 0], [-r * N_MOON * sin(a), r * N_MOON * cos(a), 0]];
}

export type Rail =
  | { kind: 'lpoint'; point: LPoint; offset?: V3 }
  | { kind: 'earthOrbit'; r: number; phase: number }
  | { kind: 'moonSurface'; angle: number };

const N_GEO = sqrt(GM_EARTH / (R_GEO * R_GEO * R_GEO));
/** Position and velocity of an object on rails. */
export function railState(rl: Rail, t: number): [V3, V3] {
  if (rl.kind === 'lpoint') {
    const [p, v] = lpoint(rl.point, t);
    if (!rl.offset) return [p, v];
    // offset is expressed in the co-rotating frame
    const th = moonAngle(t), c = cos(th), s = sin(th);
    const o = rl.offset;
    const ox = c * o[0] - s * o[1], oy = s * o[0] + c * o[1];
    return [[p[0] + ox, p[1] + oy, o[2]], [v[0] - N_MOON * oy, v[1] + N_MOON * ox, 0]];
  }
  if (rl.kind === 'earthOrbit') {
    const n = rl.r === R_GEO ? N_GEO : sqrt(GM_EARTH / (rl.r * rl.r * rl.r));
    const a = rl.phase + n * t;
    return [[rl.r * cos(a), rl.r * sin(a), 0], [-rl.r * n * sin(a), rl.r * n * cos(a), 0]];
  }
  // tidally locked: a fixed selenographic angle measured from the Earth-facing direction
  const th = moonAngle(t), m = moonPos(t), mv = moonVel(t);
  const a = th + Math.PI + rl.angle;
  const rr = R_MOON + 1;
  return [[m[0] + rr * cos(a), m[1] + rr * sin(a), 0], [mv[0] - rr * N_MOON * sin(a), mv[1] + rr * N_MOON * cos(a), 0]];
}

export { R_EARTH, R_MOON, A_MOON, R_GEO };

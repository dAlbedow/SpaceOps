/**
 * Closed-form physics, ported from the Python M0 prototype (proto/spaceops).
 * Each function here is checked against proto/vectors/m0_core.json.
 */
import { C, K_B, SIGMA_SB } from './constants';
import { atan2, cos, exp, log, ndtr, PI, sin, sqrt, TWO_PI, asin, floor, pow } from './dmath';
import { Rng } from './rng';
import { add, dot, norm, scale, sub, unit, V3 } from './vec';

// ------------------------------------------------------------ rocket equation
export const deltaV = (ve: number, m0: number, m1: number): number => ve * log(m0 / m1);
export const finalMass = (ve: number, m0: number, dv: number): number => m0 * exp(-dv / ve);
export const propellantFor = (ve: number, m0: number, dv: number): number => m0 - finalMass(ve, m0, dv);
export const jetPower = (thrust: number, ve: number): number => 0.5 * thrust * ve;
export const thrustForPower = (p: number, ve: number): number => (2 * p) / ve;

/** Rest-to-rest brachistochrone: [total time, peak speed, total delta-v]. */
export function flipAndBurn(distance: number, accel: number): [number, number, number] {
  const th = sqrt(distance / accel);
  return [2 * th, accel * th, 2 * accel * th];
}

/** Sideways offset a target gains by thrusting at accel for t seconds (the dodge-cone radius). */
export const lateralDisplacement = (accel: number, t: number): number => 0.5 * accel * t * t;

/** [t_ca, distance at max(t_ca, 0)] for straight-line relative motion. */
export function closestApproach(rp: V3, rv: V3): [number, number] {
  const vv = dot(rv, rv);
  if (vv === 0) return [0, norm(rp)];
  const t = -dot(rp, rv) / vv;
  const te = t > 0 ? t : 0;
  return [t, norm(add(rp, scale(rv, te)))];
}

/** Constant-thrust burn along a fixed direction, no gravity: [pos, vel, mass]. */
export function burnFixedDirection(p: V3, v: V3, m0: number, thrust: number, ve: number, d: V3, t: number): [V3, V3, number] {
  const u = unit(d);
  const mdot = thrust / ve;
  const m = m0 - mdot * t;
  const lr = log(m0 / m);
  return [add(add(p, scale(v, t)), scale(u, ve * (t - (m / mdot) * lr))), add(v, scale(u, ve * lr)), m];
}

// ------------------------------------------------------------ Kepler
export const keplerPeriod = (a: number, gm: number): number => TWO_PI * sqrt((a * a * a) / gm);

export function solveKepler(M: number, e: number): number {
  M = M - TWO_PI * floor(M / TWO_PI);
  let E = e < 0.8 ? M : PI;
  for (let i = 0; i < 100; i++) {
    const d = (E - e * sin(E) - M) / (1 - e * cos(E));
    E -= d;
    if (Math.abs(d) < 1e-14) break;
  }
  return E;
}

export interface Elements { a: number; e: number; inc: number; raan: number; argp: number; M0: number; gm: number; epoch?: number }

/** Position and velocity relative to the parent at time t. */
export function keplerState(el: Elements, t: number): [V3, V3] {
  const n = sqrt(el.gm / (el.a * el.a * el.a));
  const E = solveKepler(el.M0 + n * (t - (el.epoch ?? 0)), el.e);
  const cE = cos(E), sE = sin(E);
  const q = sqrt(1 - el.e * el.e);
  const b = el.a * q;
  const r = el.a * (1 - el.e * cE);
  const rp: V3 = [el.a * (cE - el.e), b * sE, 0];
  const k = (n * el.a * el.a) / r;
  const vp: V3 = [-k * sE, k * q * cE, 0];
  return [rotate(rp, el), rotate(vp, el)];
}

function rotate(v: V3, el: Elements): V3 {
  // R = Rz(raan) Rx(inc) Rz(argp)
  const ca = cos(el.argp), sa = sin(el.argp);
  let x = ca * v[0] - sa * v[1], y = sa * v[0] + ca * v[1], z = v[2];
  const ci = cos(el.inc), si = sin(el.inc);
  const y2 = ci * y - si * z, z2 = si * y + ci * z;
  y = y2; z = z2;
  const cr = cos(el.raan), sr = sin(el.raan);
  return [cr * x - sr * y, sr * x + cr * y, z];
}

// ------------------------------------------------------------ occultation
/** True if segment p1-p2 passes through the sphere's interior (endpoints inside count). */
export function segmentBlocked(p1: V3, p2: V3, c: V3, r: number): boolean {
  const d = sub(p2, p1);
  const L2 = dot(d, d);
  if (L2 === 0) return norm(sub(p1, c)) < r;
  let s = dot(sub(c, p1), d) / L2;
  s = s < 0 ? 0 : s > 1 ? 1 : s;
  return norm(sub(add(p1, scale(d, s)), c)) < r;
}

export const angularRadius = (dc: number, r: number): number => asin(r / dc);

// ------------------------------------------------------------ signatures and detection
export const irIntensity = (T: number, area: number, eps = 0.9): number => (eps * SIGMA_SB * T * T * T * T * area) / PI;
export const plumeIntensity = (waste: number): number => waste / (4 * PI);

export function radarSnr(ptx: number, gain: number, lambda: number, rcs: number, r: number,
  bw = 1e6, Tn = 500, nf = 2, loss = 2): number {
  const fourPi3 = 64 * PI * PI * PI;
  return (ptx * gain * gain * lambda * lambda * rcs) / (fourPi3 * r * r * r * r * K_B * Tn * bw * nf * loss);
}

export function passiveSnr(I: number, r: number, nei: number, bgRad = 0, pixSr = 1e-10): number {
  const b = bgRad * pixSr;
  return I / (r * r) / sqrt(nei * nei + b * b);
}

export const passiveRangeFor = (I: number, snr: number, nei: number): number => sqrt(I / (snr * nei));
export const detectionProbability = (snr: number, thr = 5): number => ndtr(snr - thr);

/** Light delay seen by an observer at time tObs for a target on a known path. */
export function lightDelay(obs: V3, tObs: number, pos: (t: number) => V3, iters = 6): number {
  let tr = tObs;
  for (let i = 0; i < iters; i++) tr = tObs - norm(sub(pos(tr), obs)) / C;
  return tObs - tr;
}

/**
 * Retarded (light-delayed) position of a target moving with velocity v: where the observer
 * sees it now. Linear motion over the delay (at most a few seconds in cislunar space).
 */
export function retardedPosition(obs: V3, p: V3, v: V3): [V3, number] {
  let tau = 0;
  for (let i = 0; i < 3; i++) tau = norm(sub(sub(p, scale(v, tau)), obs)) / C;
  return [sub(p, scale(v, tau)), tau];
}

// ------------------------------------------------------------ terminal accuracy and salvo
export const hitProbability = (sigma: number, lethal: number): number =>
  sigma <= 0 ? 1 : 1 - exp(-(lethal * lethal) / (2 * sigma * sigma));

export const independentLeakProbability = (n: number, ph: number, k: number): number =>
  1 - pow(1 - pow(1 - ph, k), n);

/** Calibrated coordination factor from M0 (reproduces the published 58/24/7% leak figures). */
export const COORDINATION = 0.4;

/**
 * Salvo leak Monte Carlo (same model as proto salvo.volley_leak_mc). Returns P(any leaker) and
 * the distribution of leakers. Used by the Salvo tab to forecast a planned salvo.
 */
export function volleyLeakMC(n: number, ph: number, volleys: number, shotsPerVolley = n,
  coordination = COORDINATION, trials = 20000, seed = 0): { pAny: number; mean: number; dist: number[] } {
  const rng = new Rng(seed);
  const counts = new Array(n + 1).fill(0);
  for (let t = 0; t < trials; t++) {
    let alive = n;
    for (let v = 0; v < volleys && alive > 0; v++) {
      const assigned = new Array(alive).fill(0);
      const hits = new Array(alive).fill(false);
      for (let s = 0; s < shotsPerVolley; s++) {
        let j: number;
        if (rng.next() < coordination) {
          let m = Infinity;
          for (const a of assigned) if (a < m) m = a;
          const cand: number[] = [];
          assigned.forEach((a, i) => { if (a === m) cand.push(i); });
          j = cand[rng.int(cand.length)];
        } else j = rng.int(alive);
        assigned[j]++;
        if (rng.next() < ph) hits[j] = true;
      }
      alive -= hits.filter(Boolean).length;
    }
    counts[alive]++;
  }
  const dist = counts.map((c) => c / trials);
  return { pAny: 1 - dist[0], mean: dist.reduce((s, p, k) => s + p * k, 0), dist };
}

// ------------------------------------------------------------ heat
export const radiatorFlux = (T: number, eps = 0.9, Tenv = 0): number => eps * SIGMA_SB * (T * T * T * T - Tenv * Tenv * Tenv * Tenv);
export const equilibriumTemperature = (Q: number, area: number, eps = 0.9, sides = 1): number =>
  sqrt(sqrt(Q / (sides * eps * SIGMA_SB * area)));

// ------------------------------------------------------------ integrator (reference)
/** RK4 two-body propagation used only to check the game integrator against M0. */
export function rk4TwoBody(p: V3, v: V3, gm: number, duration: number, dt: number): [V3, V3] {
  const acc = (x: V3): V3 => { const r = norm(x); return scale(x, -gm / (r * r * r)); };
  let t = 0;
  while (t < duration - 1e-12) {
    const h = Math.min(dt, duration - t);
    const k1v = acc(p), k1p = v;
    const p2 = add(p, scale(k1p, h / 2)), v2 = add(v, scale(k1v, h / 2));
    const k2v = acc(p2), k2p = v2;
    const p3 = add(p, scale(k2p, h / 2)), v3_ = add(v, scale(k2v, h / 2));
    const k3v = acc(p3), k3p = v3_;
    const p4 = add(p, scale(k3p, h)), v4 = add(v, scale(k3v, h));
    const k4v = acc(p4), k4p = v4;
    p = add(p, scale(add(add(k1p, scale(k2p, 2)), add(scale(k3p, 2), k4p)), h / 6));
    v = add(v, scale(add(add(k1v, scale(k2v, 2)), add(scale(k3v, 2), k4v)), h / 6));
    t += h;
  }
  return [p, v];
}

export { atan2 };

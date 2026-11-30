/**
 * Ship control: attitude (D10), the two drives (D1: milli-g fusion transit, high-g kick
 * stage), and order execution (D7): station keeping, Lambert-guided transfers, fixed burns
 * (maneuver nodes) and evasive jinks.
 */
import { gravity, lpoint, N_MOON, railState, BODIES, bodyPos } from './bodies';
import { KICK } from './components';
import { atan2, cos, sin, wrapPi, abs, sqrt, log } from './dmath';
import { lambert } from './lambert';
import { Rng } from './rng';
import { add, clampLen, dist, norm, scale, sub, unit, V3 } from './vec';
import { Order, RefPoint, Ship, World, DriveSel } from './world';

export function refState(w: World, ref: RefPoint, side: 'B' | 'R' | 'N', t = w.t): { p: V3; v: V3; a: V3 } | null {
  if (ref.kind === 'lpoint') {
    const [p, v] = railState({ kind: 'lpoint', point: ref.point, offset: ref.offset }, t);
    const n2 = N_MOON * N_MOON;
    return { p, v, a: [-n2 * p[0], -n2 * p[1], 0] };
  }
  if (ref.kind === 'ent') {
    const st = w.structs.find((x) => x.id === ref.id);
    if (st) {
      const [p, v] = railState(st.rail, t);
      const [p2, v2] = railState(st.rail, t + 1);
      return { p: ref.offset ? add(p, ref.offset) : p, v, a: sub(v2, v) };
    }
    const s = w.ships.find((x) => x.id === ref.id && x.alive);
    if (s) return { p: ref.offset ? add(s.p, ref.offset) : s.p, v: s.v, a: [0, 0, 0] };
    return null;
  }
  if (side === 'N') return null;
  const tr = w.tracks[side][String(ref.id)];
  if (!tr) return null;
  const p = add(tr.p, scale(tr.v, t - tr.last));
  return { p: ref.offset ? add(p, ref.offset) : p, v: tr.v, a: [0, 0, 0] };
}

export function thrustOf(s: Ship, drive: DriveSel): number {
  if (drive === 'transit') {
    if (!s.design.fusion || s.fusionProp <= 0) return 0;
    const h = s.sub.drive > 0.75 ? 1 : s.sub.drive > 0.3 ? 0.5 : 0;
    return (2 * s.design.fusion.jetW / s.design.fusion.ve) * h;
  }
  if (s.kickProp <= 0) return 0;
  const h = s.sub.kick > 0.75 ? 1 : s.sub.kick > 0.3 ? 0.5 : 0;
  return Math.min(s.design.kick.thrust, s.der.gLimit * s.mass) * h;
}
export const accelOf = (s: Ship, drive: DriveSel): number => thrustOf(s, drive) / s.mass;
/** Delta-v left on a drive (rocket equation on the current masses). */
export function dvLeft(s: Ship, drive: DriveSel): number {
  if (drive === 'transit') return s.design.fusion ? s.design.fusion.ve * log(s.mass / Math.max(1, s.mass - s.fusionProp)) : 0;
  const dry = s.mass - s.fusionProp;
  return KICK[s.design.kick.type].ve * log(dry / Math.max(1, dry - s.kickProp));
}

/** Station keeping / rendezvous with a moving reference (braking-curve controller). */
export function rendezvous(s: Ship, ref: { p: V3; v: V3; a: V3 }, aMax: number, t: number, holdR = 2000, vMax = 2e4): V3 {
  const rel = sub(ref.p, s.p);
  const d = norm(rel);
  const vr = sub(s.v, ref.v);
  const ff = sub(ref.a, gravity(s.p, t));
  if (d < holdR && norm(vr) < 1) return [0, 0, 0]; // inside the hold box: coast, stay cold
  const vClose = Math.min(sqrt(2 * 0.6 * aMax * Math.max(0, d - holdR * 0.5)), vMax);
  const vDes = scale(unit(rel), vClose);
  const tau = Math.max(5, Math.min(120, sqrt(d / Math.max(1e-6, aMax)) / 4));
  return clampLen(add(scale(sub(vDes, vr), 1 / tau), ff), aMax);
}

export interface Control { a: V3; drive: DriveSel; face?: V3 }

/** Compute the commanded acceleration for the ship's current order. */
export function orderControl(w: World, s: Ship, rng: Rng, dt: number): Control {
  const doc = s.order.type === 'doctrine';
  const o = doc ? s.auto : s.order;
  const setOrder = (n: Order) => { if (doc) s.auto = n; else s.order = n; };
  switch (o.type) {
    case 'coast': case 'doctrine': return { a: [0, 0, 0], drive: 'transit' };
    case 'hold': {
      const ref = refState(w, o.ref, s.side);
      if (!ref) return { a: [0, 0, 0], drive: o.drive };
      let drive = o.drive;
      const d = dist(ref.p, s.p);
      if (drive === 'transit' && accelOf(s, 'transit') <= 0) drive = 'kick';
      // never build up more closing speed than the drive has delta-v left to take off again
      const a = rendezvous(s, ref, accelOf(s, drive), w.t, d > 5e4 ? 5000 : 2000, Math.max(20, 0.45 * dvLeft(s, drive)));
      return { a, drive };
    }
    case 'transfer': return transfer(w, s, o, dt, setOrder);
    case 'node': {
      // coast until the node, turning early so the burn starts on time
      if (w.t < o.t) return { a: [0, 0, 0], drive: o.drive, face: o.dir };
      setOrder({ type: 'burn', dir: o.dir, dv: o.dv, drive: o.drive });
      return { a: [0, 0, 0], drive: o.drive, face: o.dir };
    }
    case 'burn': {
      if (o.dv <= 0) { setOrder({ type: 'coast' }); return { a: [0, 0, 0], drive: o.drive }; }
      const am = accelOf(s, o.drive);
      return { a: scale(unit(o.dir), Math.min(am, o.dv / dt)), drive: o.drive };
    }
    case 'evade': {
      // random lateral jinks with the kick stage: widens every incoming dodge cone
      const k = Math.floor(w.t / 15);
      const seed = (k * 2654435761 + s.id * 40503) >>> 0;
      const ang = (seed % 6283) / 1000;
      const on = (seed >>> 13) % 3 !== 0;
      return { a: on ? [cos(ang) * accelOf(s, 'kick'), sin(ang) * accelOf(s, 'kick'), 0] : [0, 0, 0], drive: 'kick' };
    }
  }
}

/** Cruise speed that covers distance D in time T at acceleration a (accelerate, cruise, brake). */
export function cruiseSpeed(D: number, T: number, a: number): number {
  const disc = a * a * T * T - 4 * a * D;
  if (disc <= 0) return sqrt(a * D); // cannot make it: minimum-time brachistochrone
  return (a * T - sqrt(disc)) / 2;
}

function transfer(w: World, s: Ship, o: Extract<Order, { type: 'transfer' }>, dt: number, setOrder: (n: Order) => void): Control {
  const ref = refState(w, o.ref, s.side);
  if (!ref) { setOrder({ type: 'coast' }); return { a: [0, 0, 0], drive: o.drive }; }
  const left = o.arrive - w.t;
  const d = dist(ref.p, s.p);
  const useVia = o.via && o.viaT && w.t < o.viaT - 600;
  if (o.pass) {
    // high-speed pass: build up a closing speed toward the reference, then coast through it
    const vr0 = sub(s.v, ref.v);
    const toward = unit(sub(ref.p, s.p));
    const closing = vr0[0] * toward[0] + vr0[1] * toward[1];
    if (d < 1.5e6 || (closing < 0 && d < 2e7)) { setOrder({ type: 'coast' }); return { a: [0, 0, 0], drive: 'transit' }; }
    const am = accelOf(s, 'transit');
    const ff = sub(ref.a, gravity(s.p, w.t));
    const a = clampLen(add(scale(sub(scale(toward, o.pass), vr0), 1 / 600), ff), am);
    if (norm(sub(scale(toward, o.pass), vr0)) < 5) return { a: [0, 0, 0], drive: 'transit' };
    return { a, drive: 'transit' };
  }
  if (o.drive === 'transit' && !useVia) {
    // milli-g drives: continuous-thrust guidance (accelerate, cruise, brake) timed to arrive at T
    const am = accelOf(s, 'transit');
    if (d < 3e5 && norm(sub(s.v, ref.v)) < 50) { setOrder({ type: 'hold', ref: o.ref, drive: 'transit' }); return { a: [0, 0, 0], drive: 'transit' }; }
    const vc = cruiseSpeed(d, Math.max(600, left), am * 0.6);
    return { a: rendezvous(s, ref, am, w.t, 3000, Math.max(vc, 30)), drive: 'transit' };
  }
  const vr = norm(sub(s.v, ref.v));
  const brake = (vr * vr) / (2 * 0.6 * Math.max(1e-6, accelOf(s, o.drive))) + 2e5;
  if (o.through) {
    // Lambert intercept without braking: fly through the encounter, then coast
    if (left < 120) { setOrder({ type: 'coast' }); return { a: [0, 0, 0], drive: o.drive }; }
  } else if (!useVia && (left < 1200 || d < brake)) {
    setOrder({ type: 'hold', ref: o.ref, drive: o.drive });
    return orderControl(w, s, null as unknown as Rng, dt);
  }
  if (o.replan <= w.t || !o.vReq) {
    const goal = useVia ? o.via! : refState(w, o.ref, s.side, o.arrive)!.p;
    const tEnd = useVia ? o.viaT! : o.arrive;
    const sol = lambert(s.p, goal, w.t, tEnd - w.t, o.vReq);
    o.vReq = sol.v0;
    o.replan = w.t + 1800;
  } else {
    o.vReq = add(o.vReq, scale(gravity(s.p, w.t), dt));
  }
  const dv = sub(o.vReq, s.v);
  const am = accelOf(s, o.drive);
  const need = norm(dv);
  if (need < Math.max(0.5, am * dt * 0.5)) return { a: [0, 0, 0], drive: o.drive };
  return { a: scale(unit(dv), Math.min(am, need / dt)), drive: o.drive };
}

/**
 * Terrain avoidance: every minute, coast-propagate three hours ahead; if the path hits the Moon
 * or Earth, burn away from the body (kick stage if needed) until the predicted pass is safe.
 */
export function avoidBodies(w: World, s: Ship, c: Control): Control {
  if ((s.avoidCheck ?? 0) <= w.t) {
    s.avoidCheck = w.t + 60;
    let x = s.p, u = s.v, t = w.t;
    s.avoidUntil = undefined;
    for (let i = 0; i < 90; i++) {
      [x, u] = propagateLite(x, u, t, 120);
      t += 120;
      for (const B of BODIES) {
        const bp = bodyPos(B, t);
        const now = dist(s.p, bodyPos(B, w.t));
        const dB = dist(x, bp);
        // only a predicted pass lower than where we are now counts (a launch from the surface is fine)
        if (dB < B.r + (B.id === 'moon' ? 300e3 : 800e3) && dB < now - 20e3) {
          const away = unit(sub(s.p, bodyPos(B, w.t)));
          const vt = unit(sub(s.v, scale(away, (s.v[0] * away[0] + s.v[1] * away[1]))));
          s.avoidDir = unit(add(away, scale(vt, 0.5)));
          s.avoidUntil = w.t + 60;
          i = 999; break;
        }
      }
    }
  }
  if (s.avoidUntil && s.avoidUntil > w.t && s.avoidDir) {
    const drive: DriveSel = accelOf(s, 'kick') > 0 ? 'kick' : 'transit';
    return { a: scale(s.avoidDir, accelOf(s, drive)), drive };
  }
  return c;
}

function propagateLite(p: V3, v: V3, t: number, h: number): [V3, V3] {
  const g = gravity(p, t);
  const v2 = add(v, scale(g, h));
  return [add(p, scale(v2, h)), v2];
}

/** Turn toward the desired thrust direction (or facing), then thrust along the axis. */
export function actuate(s: Ship, c: Control, dt: number): void {
  const am = norm(c.a);
  const want = am > 1e-7 ? c.a : c.face;
  if (want && norm(want) > 0) {
    const phi = atan2(want[1], want[0]);
    const err = wrapPi(phi - s.heading);
    const step = s.der.slew * dt;
    s.heading = wrapPi(s.heading + (abs(err) < step ? err : Math.sign(err) * step));
  }
  s.thrusting = '';
  s.accel = [0, 0, 0];
  if (am <= 1e-7) return;
  const err = abs(wrapPi(atan2(c.a[1], c.a[0]) - s.heading));
  if (err > 0.06) return; // still turning
  const F = Math.min(thrustOf(s, c.drive), am * s.mass);
  if (F <= 0) return;
  const ve = c.drive === 'transit' ? s.design.fusion!.ve : KICK[s.design.kick.type].ve;
  let dm = (F / ve) * dt;
  if (c.drive === 'transit') { dm = Math.min(dm, s.fusionProp); s.fusionProp -= dm; }
  else { dm = Math.min(dm, s.kickProp); s.kickProp -= dm; }
  const acc = (dm * ve) / dt / s.mass;
  s.mass -= dm;
  s.accel = [cos(s.heading) * acc, sin(s.heading) * acc, 0];
  s.thrusting = c.drive;
  const ord = s.order.type === 'doctrine' ? s.auto : s.order;
  if (ord.type === 'burn') ord.dv -= acc * dt;
  // drive waste heat that the ship must absorb
  if (c.drive === 'transit') s.heat += 1e-4 * s.design.fusion!.jetW * dt;
  else s.heat += 2e-5 * 0.5 * F * ve * dt;
}

/** Plan a transfer: the Lambert departure delta-v and the order to fly it. */
export function planTransfer(w: World, s: Ship, ref: RefPoint, hours: number, drive: DriveSel): { dv: number; ok: boolean; order: Order; v0: V3; miss: number; minHours: number; avail?: number; dv1?: number } {
  const T = hours * 3600;
  const goal = refState(w, ref, s.side, w.t + T);
  const order: Order = { type: 'transfer', ref, arrive: w.t + T, drive, replan: 0 };
  if (!goal) return { dv: 0, ok: false, order: { type: 'coast' }, v0: s.v, miss: Infinity, minHours: Infinity };
  if (drive === 'transit') {
    const a = accelOf(s, 'transit') * 0.6;
    const D = dist(goal.p, s.p);
    const minT = a > 0 ? 2 * sqrt(D / a) : Infinity;
    const vc = a > 0 ? cruiseSpeed(D, T, a) : 0;
    const dvAvail = s.design.fusion ? s.design.fusion.ve * log(s.mass / Math.max(1, s.mass - s.fusionProp)) : 0;
    const dv = 2 * vc + norm(sub(goal.v, s.v));
    return { dv, ok: T >= minT && dv <= dvAvail, order, v0: s.v, miss: 0, minHours: minT / 3600, avail: dvAvail };
  }
  const sol = lambert(s.p, goal.p, w.t, T);
  const dv1 = norm(sub(sol.v0, s.v));
  const dv2 = norm(sub(goal.v, sol.vT));
  (order as Extract<Order, { type: 'transfer' }>).vReq = sol.v0;
  const K = KICK[s.design.kick.type];
  const dry = s.mass - s.fusionProp;
  const kickAvail = K.ve * log(dry / Math.max(1, dry - s.kickProp));
  return { dv: dv1 + dv2, ok: sol.ok && dv1 + dv2 <= kickAvail, v0: sol.v0, miss: sol.miss, order, minHours: 0, avail: kickAvail, dv1 };
}

export { lpoint };

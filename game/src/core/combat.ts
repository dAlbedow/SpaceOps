/**
 * Weapons (D13, D16): diffraction-limited lasers, coilguns with dodge cones, kinetic missiles
 * with ZEM/PN guidance and IR seekers that can be fooled, point defence with engagement
 * channels and shot-look-shot. No nuclear warheads, no debris: missed munitions are removed.
 */
import { laserIntensity, MISSILES, NAVIES, ABLATION_THRESHOLD, missileNow, IMAGING_RANGE } from './components';
import { armed, kineticHit, laserHit, presentedRadius } from './damage';
import { atan2, PI, sqrt, wrapPi, abs, cos, sin } from './dmath';
import { Rng } from './rng';
import { losClear, LIDAR_REF } from './sensors';
import { add, dist, dot, norm, scale, sub, unit, V3, clampLen } from './vec';
import { Missile, Ship, Structure, Track, World } from './world';
import { gravity } from './bodies';
import { closestApproach } from './physics';

export interface Hooks {
  log: (side: 'B' | 'R' | 'N' | 'all', msg: string, kind?: 'info' | 'warn' | 'kill' | 'roe' | 'event') => void;
  score: (side: 'B' | 'R', pts: number, why: string) => void;
  hitNeutral: (by: 'B' | 'R', what: string) => void;
  killed: (s: Ship, by: 'B' | 'R') => void;
  structHit: (st: Structure, by: 'B' | 'R', pts: number) => void;
}

const enemyOf = (s: 'B' | 'R'): 'B' | 'R' => (s === 'B' ? 'R' : 'B');
const LASER_ARC = (150 * PI) / 180;
const MIN_USEFUL_I = 2e7; // W/m^2 below which a laser is not worth firing at a ship

export function inArc(s: Ship, tgt: V3, arc: number): boolean {
  const b = atan2(tgt[1] - s.p[1], tgt[0] - s.p[0]);
  return abs(wrapPi(b - s.heading)) <= arc;
}

function powerFraction(s: Ship): number {
  if (s.sub.reactor <= 0.3) return 0;
  const avail = s.design.reactorWe * (s.sub.reactor > 0.75 ? 1 : 0.5);
  return Math.min(1, avail / Math.max(1, s.der.powerDemandW));
}

/** Threatening missile tracks for a ship: those whose closest approach to it is small. */
export function inboundMissiles(w: World, s: Ship, side: 'B' | 'R' = s.side as 'B' | 'R'): { tr: Track; tgo: number; r: number }[] {
  const T = w.tracks[side];
  const out: { tr: Track; tgo: number; r: number }[] = [];
  for (const k in T) {
    const tr = T[k];
    if (tr.kind !== 'missile') continue;
    const rp = sub(tr.p, s.p), rv = sub(tr.v, s.v);
    const [tca, dca] = closestApproach(rp, rv);
    const r = norm(rp);
    if (tca > 0 && dca < Math.max(2e4, r * 0.02) && tca < 3600) out.push({ tr, tgo: tca, r });
    else if (r < 3e5 && tca > 0) out.push({ tr, tgo: tca, r });
  }
  out.sort((a, b) => a.tgo - b.tgo);
  return out;
}

export function stat(w: World, k: string, n = 1): void { w.stats[k] = (w.stats[k] ?? 0) + n; }

export function weaponsTick(w: World, rng: Rng, s: Ship, dt: number, H: Hooks): void {
  if (!s.alive || s.side === 'N') return;
  const side = s.side as 'B' | 'R';
  const T = w.tracks[side];
  const pf = powerFraction(s);
  const threats = inboundMissiles(w, s);
  const tech = NAVIES[side].tech;
  const missileAlive = (id: number) => w.missiles.some((m) => m.id === id && m.alive);
  let area: { tr: Track; tgo: number; r: number }[] | null = null;
  /** Missiles threatening this ship or any friendly within 300 km (area defence). */
  const areaThreats = () => {
    if (area) return area;
    const seen = new Set<number>();
    area = [];
    for (const f of w.ships) {
      if (!f.alive || (f.side !== s.side && f.side !== 'N') || dist(f.p, s.p) > 3e5) continue;
      for (const x of inboundMissiles(w, f, side)) if (!seen.has(x.tr.id)) { seen.add(x.tr.id); area.push({ tr: x.tr, tgo: x.tgo, r: dist(s.p, x.tr.p) }); }
    }
    area.sort((a, b) => a.tgo - b.tgo);
    return area;
  };
  for (const ws of s.weapons) {
    ws.cool = Math.max(0, ws.cool - dt);
    if (ws.hp <= 0.3) continue;
    if (ws.mode === 'hold') { ws.target = null; continue; }
    const def = ws.def;
    if (def.kind === 'laser') {
      if (pf <= 0 || s.heat >= s.design.sinkJ) continue; // no power, or the heat sink is full
      const beam = def.beamW * tech.laserBeam * pf * (ws.hp > 0.75 ? 1 : 0.5);
      // choose a target by mode: missiles first (shot-look-shot), then ships for main lasers
      let tgtId: number | null = null;
      let isMissile = false;
      const pdList = ws.mode === 'pd-area' ? areaThreats() : threats;
      const mThreat = pdList.find((x) => x.r < (def.role === 'pd' ? 6e5 : 2.5e6) && inArc(s, x.tr.p, LASER_ARC) && missileAlive(x.tr.id));
      if (ws.mode === 'manual') {
        if (ws.assigned != null && missileAlive(ws.assigned)) { tgtId = ws.assigned; isMissile = true; }
        else if (ws.assigned != null && T[String(ws.assigned)] && inArc(s, T[String(ws.assigned)].p, LASER_ARC)) tgtId = ws.assigned;
      } else if (ws.target != null && missileAlive(ws.target)) { tgtId = ws.target; isMissile = true; }
      else if (mThreat) { tgtId = mThreat.tr.id; isMissile = true; }
      else if (ws.mode === 'auto' && def.role === 'main' && s.roe !== 'hold') {
        const cand = Object.values(T).filter((tr) => tr.kind === 'ship' && tr.q >= 2 && (tr.ident === 'H' || (s.roe === 'free' && tr.ident === 'S')));
        let best: Track | null = null, bestR = Infinity;
        for (const tr of cand) {
          const r = dist(s.p, tr.p);
          if (r < bestR && laserIntensity(beam, def.lambda, def.aperture, r) > MIN_USEFUL_I && inArc(s, tr.p, LASER_ARC)) { best = tr; bestR = r; }
        }
        if (best) tgtId = best.id;
      }
      if (tgtId !== ws.target) { ws.target = tgtId; ws.dwell = 0; ws.cool = Math.max(ws.cool, def.role === 'main' ? 3 : 1.5); } // retarget: slew, settle, reacquire
      if (tgtId == null || ws.cool > 0) continue;
      if (isMissile) {
        const m = w.missiles.find((x) => x.id === tgtId)!;
        if (!losClear(s.p, m.p, w.t)) continue;
        const I = laserIntensity(beam, def.lambda, def.aperture, dist(s.p, m.p));
        m.fluence += Math.max(0, I - ABLATION_THRESHOLD) * dt;
        ws.dwell += dt;
        s.heat += (beam / def.eff - beam) * dt;
        s.lastFire = w.t;
        if (m.fluence >= missileNow(m.mtype, m.stage).shieldJm2 * (m.dummy && !MISSILES[m.mtype].dummyOnly ? 0.2 : 1)) {
          m.alive = false;
          stat(w, `pdLaser:${side}`); stat(w, `pdLaserKm:${side}`, dist(s.p, m.p) / 1e3);
          H.log(side, `${s.name} ${def.name} burned a ${MISSILES[m.mtype].name} at ${(dist(s.p, m.p) / 1e3).toFixed(0)} km`, 'info');
          ws.target = null; ws.cool = 0.5; // look: confirm the kill before the next shot
        }
      } else {
        const tgt = w.ships.find((x) => x.id === tgtId && x.alive);
        if (!tgt || !losClear(s.p, tgt.p, w.t)) continue;
        const tr = T[String(tgtId)];
        if (ws.dwell === 0) roeCheck(w, s, tr, H);
        const r = dist(s.p, tgt.p);
        const I = laserIntensity(beam, def.lambda, def.aperture, r);
        const wspot = (1.22 * def.lambda * r) / def.aperture;
        const spot = PI * (wspot * wspot + 1.6e-15 * r * r);
        ws.dwell += dt;
        s.heat += (beam / def.eff - beam) * dt;
        s.lastFire = w.t;
        const rep = laserHit(w, rng, tgt, s.p, Math.max(0, I - ABLATION_THRESHOLD) * dt, spot);
        stat(w, `laserPts:${side}`, rep.pts); stat(w, `laserSec:${side}`, dt); stat(w, `laserOn:${side}:${tgt.cls}`, rep.pts);
        afterHit(w, tgt, side, rep.pts, H);
      }
    } else if (def.kind === 'flak') {
      if (ws.cool > 0 || ws.ammo <= 0) continue;
      const x = ws.mode === 'manual' && ws.assigned != null ? (missileAlive(ws.assigned) ? { tr: T[String(ws.assigned)] ?? threats[0]?.tr, r: dist(s.p, w.missiles.find((m) => m.id === ws.assigned)!.p) } : undefined)
        : (ws.mode === 'pd-area' ? areaThreats() : threats).find((th) => th.r < def.range);
      if (!x) continue;
      const m = w.missiles.find((mm) => mm.id === (ws.mode === 'manual' ? ws.assigned : x.tr?.id) && mm.alive);
      if (!m || dist(s.p, m.p) > def.range) continue;
      ws.ammo--; ws.cool = 1 / def.rof; s.lastFire = w.t;
      const r = dist(s.p, m.p);
      const pk = def.pk * Math.max(0, 1 - r / def.range) + 0.04;
      if (rng.chance(pk)) { m.alive = false; stat(w, `flak:${side}`); H.log(side, `${s.name} flak killed an inbound missile at ${(r / 1e3).toFixed(1)} km`); }
    } else if (def.kind === 'coilgun') {
      if (ws.cool > 0 || ws.ammo <= 0 || pf <= 0 || s.roe === 'hold') continue;
      const tr = ws.mode === 'manual' ? (ws.assigned != null ? T[String(ws.assigned)] : undefined) : ws.mode === 'auto' ? coilTarget(w, s) : undefined;
      if (!tr) continue;
      const r = dist(s.p, tr.p);
      if (r > 2.5e6 || tr.q < 2 || tr.err > 2000) continue;
      if (!inArc(s, tr.p, 0.05)) continue; // spinal mount: the ship must point at the target
      const sol = lead(sub(tr.p, s.p), sub(tr.v, s.v), def.muzzle);
      if (!sol) continue;
      const [dir, tof] = sol;
      const angErr = sqrt((tr.err / r) * (tr.err / r) + 4e-12);
      const a = atan2(dir[1], dir[0]) + rng.normal() * angErr;
      const u: V3 = [cos(a), sin(a), 0];
      if (!clearLine(w, s, u, r)) continue; // friendly-fire check at launch
      roeCheck(w, s, tr, H);
      stat(w, `slugFired:${side}`);
      w.slugs.push({ id: w.nextId++, side, shooter: s.id, p: [...s.p] as V3, v: add(s.v, scale(u, def.muzzle)), m: def.slugKg, die: w.t + tof * 1.6 + 5 });
      ws.ammo--; ws.cool = 1 / (def.rof * Math.max(0.25, pf)); s.lastFire = w.t;
      s.heat += 0.5 * def.slugKg * def.muzzle * def.muzzle;
      // recoil
      s.v = sub(s.v, scale(u, (def.slugKg * def.muzzle) / s.mass));
    }
  }
}

export function coilTarget(w: World, s: Ship): Track | undefined {
  const T = w.tracks[s.side as 'B' | 'R'];
  let best: Track | undefined, bestR = Infinity;
  for (const k in T) {
    const tr = T[k];
    if (tr.kind !== 'ship' || !(tr.ident === 'H' || (s.roe === 'free' && tr.ident === 'S'))) continue;
    const r = dist(s.p, tr.p);
    if (r < bestR) { best = tr; bestR = r; }
  }
  return bestR < 2.5e6 ? best : undefined;
}

/** Firing solution for an unguided slug: direction and time of flight. */
export function lead(rp: V3, rv: V3, u: number): [V3, number] | null {
  const a = dot(rv, rv) - u * u, b = 2 * dot(rp, rv), c = dot(rp, rp);
  let t: number;
  if (abs(a) < 1e-9) t = -c / b;
  else {
    const disc = b * b - 4 * a * c;
    if (disc < 0) return null;
    const q = sqrt(disc);
    const t1 = (-b - q) / (2 * a), t2 = (-b + q) / (2 * a);
    t = Math.min(t1, t2) > 0 ? Math.min(t1, t2) : Math.max(t1, t2);
  }
  if (!(t > 0)) return null;
  return [unit(add(rp, scale(rv, t))), t];
}

/** Dodge-cone radius: how far a target can displace itself during the slug's flight. */
export function dodgeCone(accel: number, tof: number): number { return 0.5 * accel * tof * tof; }

function clearLine(w: World, s: Ship, u: V3, range: number): boolean {
  for (const o of w.ships) {
    if (!o.alive || o.id === s.id || (o.side !== s.side && o.side !== 'N')) continue;
    const d = sub(o.p, s.p), along = dot(d, u);
    if (along < 0 || along > range * 1.2) continue;
    const perp = norm(sub(d, scale(u, along)));
    if (perp < 2000) return false;
  }
  for (const st of w.structs) {
    const d = sub(st.p, s.p), along = dot(d, u);
    if (along < 0 || along > range * 1.2) continue;
    if (norm(sub(d, scale(u, along))) < 3000 && (st.side === s.side || st.noStrike)) return false;
  }
  return true;
}

/** Strict identification rules: engaging anything not identified Hostile is a violation. */
export function roeCheck(w: World, s: Ship, tr: Track | undefined, H: Hooks): void {
  if (!tr || tr.ident === 'H') return;
  const side = s.side as 'B' | 'R';
  H.score(side, -100, `ROE: ${s.name} engaged a contact identified ${tr.ident === 'N' ? 'Neutral' : tr.ident === 'S' ? 'Suspect' : 'Unknown'}`);
  H.log(side, `ROE violation: ${s.name} fired on track ${tr.id} (not identified Hostile)`, 'roe');
}

function afterHit(w: World, tgt: Ship, by: 'B' | 'R', pts: number, H: Hooks): void {
  if (tgt.side === 'N') H.hitNeutral(by, tgt.name);
  if (tgt.alive && (tgt.structure <= 0 || tgt.sub.reactor <= 0 && tgt.sub.crew <= 0.2)) {
    tgt.alive = false; tgt.killed = true;
    H.killed(tgt, by);
  }
}

// ------------------------------------------------------------ missiles
export function launchMissile(w: World, s: Ship, targetId: number, H: Hooks, tot?: number): boolean {
  const cell = s.weapons.find((x) => x.def.kind === 'missiles' && x.ammo > 0 && x.hp > 0.3);
  if (!cell || cell.def.kind !== 'missiles') return false;
  const T = w.tracks[s.side as 'B' | 'R'];
  const tr = T[String(targetId)];
  if (!tr) return false;
  const u = unit(sub(tr.p, s.p));
  if (!clearLine(w, s, u, Math.min(dist(s.p, tr.p), 2e5))) return false;
  roeCheck(w, s, tr, H);
  cell.ammo--;
  const M = MISSILES[cell.def.missile];
  stat(w, `launch:${s.side}:${cell.def.missile}`);
  const ang = atan2(u[1], u[0]) + (w.missiles.length % 7 - 3) * 0.02;
  w.missiles.push({
    id: w.nextId++, side: s.side as 'B' | 'R', mtype: cell.def.missile, launcher: s.id,
    p: add(s.p, scale([cos(ang), sin(ang), 0], s.der.radius + 30)), v: add(s.v, scale([cos(ang), sin(ang), 0], 60)),
    dv: M.dv, alive: true, target: targetId, aim: [...tr.p] as V3, aimV: [...tr.v] as V3, seeker: null, t0: w.t, fluence: 0, boost: 0, tot,
    ...(M.dummyOnly ? { dummy: true } : {}),
  });
  s.lastFire = w.t;
  return true;
}

interface SeekCand { id: number; p: V3; v: V3; I: number; kind: 'ship' | 'decoy' | 'struct' }

/** Semi-active lidar: is a ship of `side` holding its lidar on this target? */
export function illuminated(w: World, side: 'B' | 'R', tgt: Ship): boolean {
  for (const f of w.ships) {
    if (!f.alive || f.side !== side || !f.lidar || f.design.lidarW <= 0) continue;
    const R = LIDAR_REF * sqrt(sqrt(f.design.lidarW / 1e6));
    if (dist(f.p, tgt.p) < R && losClear(f.p, tgt.p, w.t)) return true;
  }
  return false;
}

export function missilesTick(w: World, rng: Rng, dt: number, H: Hooks, sig: (s: Ship, from: V3) => number): void {
  for (const m of w.missiles) {
    if (!m.alive) continue;
    let M = missileNow(m.mtype, m.stage);
    const T = w.tracks[m.side];
    const tr = T[String(m.target)];
    if (tr) { m.aim = [...tr.p] as V3; m.aimV = [...tr.v] as V3; m.lost = 0; }
    else {
      m.aim = add(m.aim, scale(m.aimV, dt));
      m.lost = (m.lost ?? 0) + dt;
      if (m.seeker == null && m.lost > 300) { m.alive = false; stat(w, `missed:${m.side}`); continue; } // no target: removed
    }
    // seeker: lock the brightest thing near the aim point once close enough
    const rAim = dist(m.p, m.aim);
    if (rAim < 2.5e6) {
      const cands: SeekCand[] = [];
      const kindS = M.seeker ?? 'ir';
      for (const s of w.ships) if (s.alive && s.side !== m.side) {
        if (kindS === 'sal' && !illuminated(w, m.side, s)) continue; // no lidar light on it: nothing to see
        cands.push({ id: s.id, p: s.p, v: s.v, I: kindS === 'sal' ? 1e12 : sig(s, m.p), kind: 'ship' });
      }
      if (kindS !== 'sal') for (const d of w.decoys) if (d.alive && d.side !== m.side) cands.push({ id: d.id, p: d.p, v: d.v, I: d.sig, kind: 'decoy' });
      const aimDir = unit(sub(m.aim, m.p));
      const fov = M.fov ?? 0.985;
      let best: SeekCand | null = null, bestI = 0;
      for (const c of cands) {
        const d = sub(c.p, m.p), r = norm(d);
        if (r > 3e6) continue;
        if (kindS === 'imaging' && c.kind === 'decoy' && r < IMAGING_RANGE) continue; // resolved: not a ship
        const cosA = dot(unit(d), aimDir);
        if (cosA < fov) continue; // field of view around the aim point (default 10 degrees)
        if (!losClear(m.p, c.p, w.t)) continue;
        const snr = c.I / (r * r) / M.seekerNei;
        if (snr < 5) continue;
        // seekers weight brightness by closeness to where the target is expected
        const off = dist(c.p, m.aim);
        const score = snr / (1 + off / 5e4);
        if (score > bestI) { bestI = score; best = c; }
      }
      if (best) m.seeker = best.id;
    }
    let tp = m.aim, tv = m.aimV;
    if (m.seeker != null) {
      const s = w.ships.find((x) => x.id === m.seeker && x.alive);
      const d = w.decoys.find((x) => x.id === m.seeker && x.alive);
      if (s && M.seeker === 'sal' && !illuminated(w, m.side, s)) m.seeker = null; // the light went out
      else if (s) { tp = s.p; tv = s.v; } else if (d) { tp = d.p; tv = d.v; } else m.seeker = null;
    }
    // guidance
    const r = sub(tp, m.p), rv = sub(tv, m.v);
    const R = norm(r);
    const closing = -dot(r, rv) / Math.max(1, R);
    const tgo = closing > 10 ? R / closing : R / 10;
    let a: V3 = [0, 0, 0];
    const terminal = tgo < 60;
    // inside the laser zone: release decoys and sprint with what is left of the reserve
    const sprint = R < 2.5e6 && !m.dummy;
    if (sprint && !m.released) {
      m.released = true;
      // two-stage: the bus drops away; the kill vehicle goes on with its own delta-v
      if (MISSILES[m.mtype].kv && !m.dummy) { m.stage = 2; M = missileNow(m.mtype, 2); m.dv = M.dv; }
      for (let k = 0; k < (M.decoys ?? 2); k++) {
        const off: V3 = [rng.normal() * 30, rng.normal() * 30, 0];
        w.missiles.push({ ...m, id: w.nextId++, p: add(m.p, off), v: add(m.v, scale(off, 0.5)), dv: m.dv * 0.6, dummy: true, released: true, fluence: 0, aim: [...m.aim] as V3, aimV: [...m.aimV] as V3 });
      }
    }
    // time on target: pace the cruise closing speed so the whole strike arrives together
    let vcT = M.dv * 0.5;
    if (m.tot && !m.dummy) {
      const left = m.tot - w.t - Math.min(R, 2.5e6) / (M.dv * 0.8);
      if (left > 30) vcT = Math.max(200, Math.min(M.dv * 0.6, Math.max(0, R - 2.5e6) / left));
    }
    if (m.dv > 0) {
      const ur = unit(r);
      const zem = add(r, scale(rv, tgo));
      const zemPerp = sub(zem, scale(ur, dot(zem, ur)));
      const zp = norm(zemPerp);
      if (m.stage === 2) {
        // kill vehicle: proportional navigation on the zero-effort miss, all of its delta-v for divert
        const db = terminal ? 0.3 : Math.max(50, R * 1e-4);
        if (zp > db) a = clampLen(scale(zemPerp, 3 / (tgo * tgo)), M.accel);
      } else if (sprint && !terminal && m.dv > M.dv * 0.1 && closing < M.dv) {
        a = clampLen(add(scale(ur, M.accel * 0.6), clampLen(scale(zemPerp, 3 / (tgo * tgo)), M.accel * 0.6)), M.accel);
      } else if (!terminal && closing < vcT && m.dv > M.dv * 0.5) {
        // boost: build closing speed while steering out the predicted miss
        const lat = clampLen(scale(zemPerp, 3 / (tgo * tgo)), M.accel * 0.7);
        a = clampLen(add(scale(ur, M.accel), lat), M.accel);
      } else {
        // midcourse and terminal: proportional navigation on the zero-effort miss
        const db = terminal ? 0.3 : Math.max(50, R * 1e-4);
        const reserve = terminal ? 0 : M.dv * 0.2;
        if (zp > db && m.dv > reserve) a = clampLen(scale(zemPerp, 3 / (tgo * tgo)), M.accel);
      }
      const da = norm(a) * dt;
      if (da > m.dv) a = scale(a, m.dv / Math.max(1e-9, da));
      m.dv = Math.max(0, m.dv - norm(a) * dt);
    }
    m.boost = norm(a) > 0 ? 1 : 0;
    const g = gravity(m.p, w.t);
    const v0 = m.v;
    m.v = add(m.v, scale(add(a, g), dt));
    const p0 = m.p;
    m.p = add(m.p, scale(m.v, dt));
    // fuzing: closest approach during the step against every possible victim
    if (!m.dummy) fuze(w, rng, m, p0, v0, dt, H, M, tp, R, closing);
    // missed munitions are removed (no debris)
    if (m.alive && (w.t - m.t0 > 6 * 3600 || (closing < -50 && R > 2e4 && m.seeker != null) || (m.dummy && R < 2e3))) { m.alive = false; if (!m.dummy) stat(w, `missed:${m.side}`); }
  }
  w.missiles = w.missiles.filter((m) => m.alive);
}

function fuze(w: World, rng: Rng, m: Missile, p0: V3, v0: V3, dt: number, H: Hooks, M: typeof MISSILES['lance'], tp: V3, R: number, closing: number) {
  if (M.warhead === 'frag') {
    if (m.seeker == null) return;
    const s = w.ships.find((x) => x.id === m.seeker && x.alive);
    const d = w.decoys.find((x) => x.id === m.seeker && x.alive);
    const tpos = s ? s.p : d ? d.p : null;
    if (!tpos) return;
    const rr = dist(m.p, tpos);
    if (rr < M.fuze || (closing > 0 && rr < closing * dt * 1.2)) {
      m.alive = false;
      if (d) { d.alive = false; return; }
      if (!s) return;
      const rad = presentedRadius(s, m.p);
      const cloud = rr * 0.06 + 5;
      const p = Math.min(1, (rad * rad) / (cloud * cloud));
      let hits = 0;
      for (let i = 0; i < M.fragments; i++) if (rng.next() < p) hits++;
      const u = norm(sub(s.v, m.v));
      let pts = 0;
      for (let i = 0; i < hits; i++) pts += kineticHit(w, rng, s, m.p, M.fragKg, u).pts;
      stat(w, `frag:${m.side}`); stat(w, `fragHits:${m.side}`, hits); stat(w, `fragPts:${m.side}`, pts);
      H.log(m.side, `${M.name} burst ${(rr / 1e3).toFixed(1)} km from ${s.name}: ${hits} fragment hits`, 'info');
      afterHit(w, s, m.side, pts, H);
    }
    return;
  }
  // hit-to-kill: test every ship, decoy and structure for a collision during the step
  for (const s of w.ships) {
    if (!s.alive || s.side === m.side && w.t - m.t0 < 30) continue;
    const rp = sub(p0, s.p), rv = sub(m.v, s.v);
    const [tca] = closestApproach(rp, rv);
    if (tca < 0 || tca > dt) continue;
    const dca = norm(add(rp, scale(rv, tca)));
    if (dca < presentedRadius(s, p0)) {
      m.alive = false;
      const rep = kineticHit(w, rng, s, p0, M.mass, norm(rv));
      stat(w, `htk:${m.side}`); stat(w, `htkPts:${m.side}`, rep.pts);
      H.log(m.side, `${M.name} hit ${s.name} at ${(norm(rv) / 1e3).toFixed(1)} km/s (${rep.penetrated ? 'penetrated' : 'stopped by armour'})`, 'info');
      afterHit(w, s, m.side, rep.pts, H);
      return;
    }
  }
  for (const d of w.decoys) {
    if (!d.alive || d.side === m.side) continue;
    const rp = sub(p0, d.p), rv = sub(m.v, d.v);
    const [tca] = closestApproach(rp, rv);
    if (tca >= 0 && tca <= dt && norm(add(rp, scale(rv, tca))) < 15) { m.alive = false; d.alive = false; return; }
  }
  for (const st of w.structs) {
    const rp = sub(p0, st.p), rv = sub(m.v, st.v);
    const [tca] = closestApproach(rp, rv);
    if (tca >= 0 && tca <= dt && norm(add(rp, scale(rv, tca))) < st.radius) {
      m.alive = false;
      H.structHit(st, m.side, (0.5 * M.mass * norm(rv) * norm(rv)) / 2e8);
      return;
    }
  }
}

export function slugsTick(w: World, rng: Rng, dt: number, H: Hooks): void {
  for (const sl of w.slugs) {
    const g = gravity(sl.p, w.t);
    const p0 = sl.p;
    sl.v = add(sl.v, scale(g, dt));
    sl.p = add(sl.p, scale(sl.v, dt));
    let hit = false;
    for (const s of w.ships) {
      if (!s.alive || s.id === sl.shooter) continue;
      const rp = sub(p0, s.p), rv = sub(sl.v, s.v);
      const [tca] = closestApproach(rp, rv);
      if (tca < 0 || tca > dt) continue;
      if (norm(add(rp, scale(rv, tca))) < presentedRadius(s, p0)) {
        const rep = kineticHit(w, rng, s, p0, sl.m, norm(rv));
        stat(w, `slugHit:${sl.side}`); stat(w, `slugPts:${sl.side}`, rep.pts);
        H.log(sl.side, `Coilgun slug hit ${s.name} at ${(norm(rv) / 1e3).toFixed(1)} km/s${rep.penetrated ? ' and penetrated' : rep.radiators ? ' (radiators)' : ''}`, 'info');
        afterHit(w, s, sl.side, rep.pts, H);
        hit = true; break;
      }
    }
    if (!hit) for (const st of w.structs) {
      const rp = sub(p0, st.p), rv = sub(sl.v, st.v);
      const [tca] = closestApproach(rp, rv);
      if (tca >= 0 && tca <= dt && norm(add(rp, scale(rv, tca))) < st.radius) {
        H.structHit(st, sl.side, (0.5 * sl.m * norm(rv) * norm(rv)) / 2e8); hit = true; break;
      }
    }
    if (hit) sl.die = -1;
  }
  w.slugs = w.slugs.filter((sl) => sl.die > w.t);
}

export { armed, enemyOf };

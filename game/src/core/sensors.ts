/**
 * Sensors (D8, D11, D12): passive IR with inverse-square detection, planetary-disk clutter,
 * Sun glare, occultation by Earth and Moon, light-delayed observations, cued telescopes,
 * lidar ranging with ESM intercept, triangulation over the datalink, classification and
 * identification. Fusion is deliberately simple: a track keeps an error radius and a noisy
 * position, not a full Kalman filter.
 */
import { BODIES, bodyPos, SUN_DIR } from './bodies';
import { NAVIES, MISSILES, missileNow } from './components';
import { acos, PI, sqrt, asin, cos, sin, abs, atan2 } from './dmath';
import { detectionProbability, retardedPosition, segmentBlocked } from './physics';
import { Rng } from './rng';
import { dist, dot, norm, sub, unit, V3 } from './vec';
import { Ident, Ship, Track, World } from './world';
import { kfInit, kfUpdate, kfUpdateScalar, kfErr, kfEllipse, kfPredict, measCov, KF } from './kalman';

export const NEI_SEARCH = 3e-12;  // W/m^2, wide-field search
export const NEI_TELE_1M = 3e-14; // W/m^2 for a 1 m cued telescope (scales 1/D^2)
export const SIG_SEARCH = 50e-6;  // rad
export const SENSOR_DT = 2;       // s between sensor looks
export const TRACK_DROP = 900;    // s without an observation
export const LIDAR_REF = 3e7;     // m: lidar range at 1 MW, 100 m^2
export const ESM_FACTOR = 8;      // ESM hears a lidar this many times farther than it can range

export function losClear(a: V3, b: V3, t: number): boolean {
  for (const B of BODIES) if (segmentBlocked(a, b, bodyPos(B, t), B.r * 0.999)) return false;
  return true;
}

/** Clutter multiplier on the noise floor for a target seen from obs. */
export function clutter(obs: V3, tgt: V3, t: number): number {
  const d = sub(tgt, obs), r = norm(d), u = unit(d);
  let k = 1;
  for (const B of BODIES) {
    const c = sub(bodyPos(B, t), obs), rc = norm(c);
    if (r > rc) continue; // the body is in front: occultation, handled by losClear
    const ang = acos(Math.min(1, dot(u, c) / rc));
    if (ang < asin(Math.min(1, B.r / rc))) k = Math.max(k, B.clutter);
  }
  const sunAng = acos(Math.min(1, dot(u, SUN_DIR)));
  if (sunAng < 0.05) k = Math.max(k, 300);
  return k;
}

/** IR intensity (W/sr) of a ship seen from a direction, given its state. */
export function shipSignature(s: Ship, from: V3): number {
  const D = s.der;
  const sinkFrac = Math.min(1, s.heat / Math.max(1, s.design.sinkJ));
  const Th = 170 + 160 * sinkFrac;
  const hullArea = D.zoneArea.port * 2 + D.zoneArea.bow * 2;
  let I = (0.9 * 5.670374419e-8 * Th * Th * Th * Th * hullArea * 0.25) / PI;
  if (s.radiators && s.radArea > 0) {
    const rel = atan2(from[1] - s.p[1], from[0] - s.p[0]) - s.heading;
    const face = abs(sin(rel)) + 0.05;
    const T = s.design.radiatorT;
    I += ((0.9 * 5.670374419e-8 * T * T * T * T * s.radArea * 2) / PI) * 0.5 * face;
  }
  if (s.thrusting === 'transit' && s.design.fusion) I += (0.02 * s.design.fusion.jetW) / (4 * PI);
  if (s.thrusting === 'kick') I += D.sigKick - D.sigWarm;
  if (s.lastFire > 0) I += 2e5; // weapon waste-heat flash
  return I;
}

interface Obs { obs: V3; sigma: number; range: boolean; tele: boolean; truthP: V3; truthV: V3; lag: number; flux?: number; by?: number }

/**
 * v0.5 angles-only tracking (world flag 'ao'): a passive sensor measures direction and brightness,
 * not range. A new track's range is guessed from brightness, assuming a typical warship with its
 * radiators out (so a dark ship looks farther than it is); after that, range comes only from
 * geometry: a second observer at a different bearing, the observer's own manoeuvre, or lidar.
 * Missile tracks keep the classic model (close-in, point-defence sensors).
 */
export const I_REF_SHIP = 3e6;   // W/sr: assumed intensity for brightness ranging
export const AO_INIT_SIGR = 0.6; // initial range sigma as a fraction of the guess

/** Run one sensor cycle for both sides. */
export function sensorsTick(w: World, rng: Rng): void {
  for (const side of ['B', 'R'] as const) {
    const obsMap = new Map<number, Obs[]>();
    const kinds = new Map<number, 'ship' | 'missile' | 'decoy'>();
    const own = w.ships.filter((s) => s.alive && s.side === side && s.sub.sensors > 0.05);
    const tech = NAVIES[side].tech;
    const note = (id: number, o: Obs, k: 'ship' | 'missile' | 'decoy') => {
      if (!obsMap.has(id)) obsMap.set(id, []);
      obsMap.get(id)!.push(o); kinds.set(id, k);
    };
    for (const o of own) {
      const sensQ = o.sub.sensors;
      const D = o.design.telescope * tech.sensorAperture * (sensQ > 0.5 ? 1 : 0.5);
      const neiT = NEI_TELE_1M / (D * D);
      const sigT = (1.22 * 4e-6) / Math.max(0.2, D);
      const lidarR = o.lidar && o.design.lidarW > 0 ? LIDAR_REF * sqrt(sqrt(o.design.lidarW / 1e6)) : 0;
      const cued = o.tele != null ? w.tracks[side][String(o.tele)] : undefined;
      // ships (enemy and neutral)
      // unresolved groups (optional, flag 'unresolved'): ships closer together than the sensor's
      // angular resolution, as seen from here, are one brighter blob reported at their centroid
      const merged = new Map<number, { I: number; p: V3 }>(); // leader id -> summed intensity, weighted position
      const hidden = new Set<number>();
      if (w.flags.unresolved) {
        const vis = w.ships.filter((x) => x.alive && x.side !== side && losClear(o.p, x.p, w.t));
        for (let i = 0; i < vis.length; i++) {
          const a = vis[i];
          if (hidden.has(a.id)) continue;
          const ua = unit(sub(a.p, o.p));
          let I = shipSignature(a, o.p), px = a.p[0] * I, py = a.p[1] * I, pz = a.p[2] * I, n = 1;
          for (let j = i + 1; j < vis.length; j++) {
            const b = vis[j];
            if (hidden.has(b.id)) continue;
            const res = cued && (cued.id === a.id || cued.id === b.id) ? sigT : SIG_SEARCH;
            const ub = unit(sub(b.p, o.p));
            if (acos(Math.min(1, dot(ua, ub))) >= res) continue;
            const Ib = shipSignature(b, o.p);
            I += Ib; px += b.p[0] * Ib; py += b.p[1] * Ib; pz += b.p[2] * Ib; n++;
            hidden.add(b.id);
          }
          if (n > 1) merged.set(a.id, { I, p: [px / I, py / I, pz / I] });
        }
      }
      for (const s of w.ships) {
        if (!s.alive || s.side === side || hidden.has(s.id)) continue;
        const grp = merged.get(s.id);
        const sp: V3 = grp ? grp.p : s.p;
        const r = dist(o.p, sp);
        if (!losClear(o.p, sp, w.t)) continue;
        const I = grp ? grp.I : shipSignature(s, o.p);
        const k = clutter(o.p, s.p, w.t);
        const snrS = I / (r * r) / (NEI_SEARCH * k);
        const isCued = cued && cued.id === s.id;
        const snrT = isCued ? I / (r * r) / (neiT * k) : 0;
        const pd = Math.max(detectionProbability(snrS), isCued ? detectionProbability(snrT) : 0) * sensQ;
        if (rng.next() >= pd) continue;
        const [rp, lag] = retardedPosition(o.p, sp, s.v);
        const rcs = 2 * s.der.radius * s.der.length * 0.3;
        const ranged = lidarR > 0 && r < lidarR * sqrt(sqrt(rcs / 100));
        note(s.id, { obs: o.p, sigma: isCued ? sigT : SIG_SEARCH, range: ranged, tele: !!isCued && snrT > 5, truthP: rp, truthV: s.v, lag, flux: I / (r * r), by: o.id }, 'ship');
      }
      // missiles: bright while boosting, faint while coasting
      for (const m of w.missiles) {
        if (!m.alive || m.side === side) continue;
        const r = dist(o.p, m.p);
        if (r > 4e7 || !losClear(o.p, m.p, w.t)) continue;
        const M = missileNow(m.mtype, m.stage);
        const I = m.boost > 0 ? 0.03 * 0.5 * M.mass * M.accel * M.ve * (M.sigK ?? 1) / (4 * PI) : 40;
        const snr = I / (r * r) / (NEI_SEARCH * clutter(o.p, m.p, w.t));
        if (rng.next() >= detectionProbability(snr) * sensQ) continue;
        const [rp, lag] = retardedPosition(o.p, m.p, m.v);
        note(m.id, { obs: o.p, sigma: SIG_SEARCH, range: lidarR > 0 && r < lidarR * 0.3, tele: false, truthP: rp, truthV: m.v, lag }, 'missile');
      }
      // decoys look like the ship they mimic
      for (const d of w.decoys) {
        if (!d.alive || d.side === side) continue;
        const r = dist(o.p, d.p);
        if (!losClear(o.p, d.p, w.t)) continue;
        const snr = d.sig / (r * r) / (NEI_SEARCH * clutter(o.p, d.p, w.t));
        if (rng.next() >= detectionProbability(snr) * sensQ) continue;
        const [rp, lag] = retardedPosition(o.p, d.p, d.v);
        const isCued = cued && cued.id === d.id;
        note(d.id, { obs: o.p, sigma: isCued ? sigT : SIG_SEARCH, range: lidarR > 0 && r < lidarR * 0.5, tele: !!isCued, truthP: rp, truthV: d.v, lag, flux: d.sig / (r * r), by: o.id }, 'decoy');
      }
    }
    // ESM: enemy lidars are heard far beyond their own range
    for (const s of w.ships) {
      if (!s.alive || s.side === side || !s.lidar || s.design.lidarW <= 0) continue;
      const R = LIDAR_REF * sqrt(sqrt(s.design.lidarW / 1e6)) * ESM_FACTOR;
      for (const o of own) {
        if (dist(o.p, s.p) < R && losClear(o.p, s.p, w.t)) {
          const [rp, lag] = retardedPosition(o.p, s.p, s.v);
          note(s.id, { obs: o.p, sigma: 2e-4, range: false, tele: false, truthP: rp, truthV: s.v, lag }, 'ship');
          const tr = w.tracks[side][String(s.id)];
          if (tr && tr.ident !== 'H') tr.ident = 'S';
          break;
        }
      }
    }
    fuse(w, rng, side, obsMap, kinds);
  }
}

function fuse(w: World, rng: Rng, side: 'B' | 'R', obsMap: Map<number, Obs[]>, kinds: Map<number, 'ship' | 'missile' | 'decoy'>): void {
  const T = w.tracks[side];
  const mesh = NAVIES[side].tech.datalink === 'mesh';
  for (const [id, all] of obsMap) {
    // best observation first; a hub datalink only fuses observers near the best one
    const list = [...all].sort((a, b) => a.sigma * dist(a.obs, a.truthP) - b.sigma * dist(b.obs, b.truthP));
    const used = mesh ? list : list.filter((o) => dist(o.obs, list[0].obs) < 1e8);
    const kind = kinds.get(id)!;
    const prev = T[String(id)];
    let kf = prev?.kf;
    const ao = !!w.flags.ao && kind !== 'missile';
    for (const o of used) {
      const d = sub(o.truthP, o.obs), r = norm(d), ux = d[0] / r, uy = d[1] / r;
      const t = w.t - o.lag;
      if (ao && !o.range) {
        // angles only: a noisy direction, placed at the range we already believe (or guess)
        const sigP = o.sigma * r;
        const a = atan2(uy, ux) + (rng.normal() * sigP) / r;
        const mx = cos(a), my = sin(a);
        if (kf) {
          // the target lies on the measured line of sight: n . x = n . obs, n across the line
          const tt = Math.max(kf.t, t);
          const px = kf.x[0] + kf.x[2] * (tt - kf.t) - o.obs[0], py = kf.x[1] + kf.x[3] * (tt - kf.t) - o.obs[1];
          const rg = Math.max(1e5, sqrt(px * px + py * py));
          const nx = -my, ny = mx, sa = o.sigma * rg;
          kfUpdateScalar(kf, [nx, ny, 0, 0], nx * o.obs[0] + ny * o.obs[1], sa * sa, tt, [px / rg, py / rg]);
        } else {
          const rg = o.flux && o.flux > 0 ? sqrt(I_REF_SHIP / o.flux) : 4e7; // brightness range, or a generic guess (ESM)
          const R = measCov(mx, my, AO_INIT_SIGR * rg, o.sigma * rg);
          kf = kfInit([o.obs[0] + mx * rg, o.obs[1] + my * rg], R, t, 3e3, 0.4);
        }
        continue;
      }
      const sigR = o.range ? 5 : 0.5 * r; // classic: passive range with 50% noise
      const sigP = o.sigma * r;
      const R = measCov(ux, uy, sigR, sigP);
      // sample the measurement from the same covariance
      const n1 = rng.normal() * sigR, n2 = rng.normal() * sigP;
      const z: [number, number] = [o.truthP[0] + ux * n1 - uy * n2, o.truthP[1] + uy * n1 + ux * n2];
      if (!kf) kf = kfInit(z, R, t, kind === 'missile' ? 6e3 : 3e3, kind === 'missile' ? 40 : 0.4);
      else kfUpdate(kf, z, R, Math.max(kf.t, t));
    }
    if (!kf) continue;
    let geo: { rho: number; anc?: Track['anc'] } | null = null;
    if (ao) geo = rangeGeometry(w, rng, kf, used, prev);
    const err = kfErr(kf);
    const q: 1 | 2 | 3 = kf.n < 3 ? 1 : err <= 5e3 ? 3 : err <= 5e5 ? 2 : 1;
    const first = used[0];
    const r = dist(first.obs, first.truthP);
    const tr: Track = prev ?? { id, kind, q, p: [0, 0, 0], v: [0, 0, 0], err, first: w.t, last: w.t, ident: 'U', cls: '?', teleDwell: 0, bearingOnly: true, seenBy: 0, lag: 0, kf, ell: [err, err, 0] };
    tr.kf = kf;
    if (w.flags.ao) { tr.flux = first.flux ?? 0; tr.from = [...first.obs] as V3; tr.coast = false; if (geo) { tr.rho = geo.rho; tr.anc = geo.anc; } }
    tr.q = q; tr.err = err; tr.last = w.t; tr.bearingOnly = q === 1; tr.seenBy = used.length; tr.lag = first.lag;
    tr.p = [kf.x[0], kf.x[1], 0]; tr.v = [kf.x[2], kf.x[3], 0];
    tr.ell = kfEllipse(kf);
    if (used.some((o) => o.tele) && r < 4e7) tr.teleDwell += 2;
    identify(w, side, tr);
    T[String(id)] = tr;
  }
  // v0.5: tracks not seen on this look coast on the filter's prediction; the ellipse grows
  if (w.flags.ao) for (const k of Object.keys(T)) {
    const tr = T[k];
    if (obsMap.has(tr.id) || tr.kind === 'missile') continue;
    kfPredict(tr.kf, w.t);
    tr.p = [tr.kf.x[0], tr.kf.x[1], 0]; tr.v = [tr.kf.x[2], tr.kf.x[3], 0];
    tr.err = kfErr(tr.kf); tr.ell = kfEllipse(tr.kf); tr.coast = true;
    tr.q = tr.err <= 5e3 ? 3 : tr.err <= 5e5 ? 2 : 1;
    tr.bearingOnly = tr.q === 1;
  }
  for (const k of Object.keys(T)) {
    const tr = T[k];
    const gone = !entityAlive(w, tr.id);
    if (gone || w.t - tr.last > TRACK_DROP) delete T[k];
  }
}

/**
 * v0.5: how much range information the geometry of this look gives, applied to the filter.
 * Sources: two observers seeing it from different directions (triangulation), the anchor observer
 * having thrust itself off its coasting path since the track began (parallax), lidar (handled as a
 * ranged measurement). The filter is then not allowed to be surer of range than that: bearing-only
 * updates on a linear filter otherwise grow falsely confident as a target crosses the sky.
 */
function rangeGeometry(w: World, rng: Rng, kf: KF, used: Obs[], prev: Track | undefined): { rho: number; anc?: Track['anc'] } {
  const best = used[0];
  const d = sub(best.truthP, best.obs), r = norm(d), u = [d[0] / r, d[1] / r];
  let rho = Infinity;
  if (used.some((o) => o.range)) rho = 5 / r;
  for (let i = 0; i < used.length; i++) for (let j = i + 1; j < used.length; j++) {
    const a = unit(sub(used[i].truthP, used[i].obs)), b = unit(sub(used[j].truthP, used[j].obs));
    const sn = abs(a[0] * b[1] - a[1] * b[0]);
    if (sn > 0.05) rho = Math.min(rho, (1.4 * Math.max(used[i].sigma, used[j].sigma)) / sn);
  }
  // parallax: the anchor observer's displacement from thrust, across the line of sight
  let anc = prev?.anc;
  const ancObs = anc ? used.find((o) => o.by === anc!.ship) : undefined;
  const ancShip = anc ? w.ships.find((s) => s.id === anc!.ship && s.alive) : undefined;
  if (anc && ancObs && ancShip && ancShip.tdp && ancShip.tdv) {
    const dt = w.t - anc.t;
    const dx = ancShip.tdp[0] - anc.tdp[0] - anc.tdv[0] * dt, dy = ancShip.tdp[1] - anc.tdp[1] - anc.tdv[1] * dt;
    const dperp = abs(dx * u[1] - dy * u[0]);
    if (dperp > 1) rho = Math.min(rho, (ancObs.sigma * r) / dperp);
  } else if (!anc || !ancShip || (prev && w.t - prev.last > 600)) {
    const sh = w.ships.find((s) => s.id === best.by);
    anc = sh ? { ship: sh.id, t: w.t, tdp: [...(sh.tdp ?? [0, 0, 0])] as V3, tdv: [...(sh.tdv ?? [0, 0, 0])] as V3 } : undefined;
  }
  const have = Math.min(prev?.rho ?? AO_INIT_SIGR, rho);
  // estimated range and line of sight (the filter's, not the truth)
  const ex = kf.x[0] - best.obs[0], ey = kf.x[1] - best.obs[1], re = Math.max(1e5, sqrt(ex * ex + ey * ey)), ux = ex / re, uy = ey / re;
  const P = kf.P;
  const along = P[0] * ux * ux + 2 * P[1] * ux * uy + P[5] * uy * uy;
  // new geometric range information better than the filter holds: a range measurement of that quality
  if (rho < Infinity && !used.some((o) => o.range) && (rho * r) * (rho * r) < along) {
    const sR = rho * r, n1 = rng.normal() * sR;
    const z: [number, number] = [best.truthP[0] + u[0] * n1, best.truthP[1] + u[1] * n1];
    // range only: across the line of sight it adds nothing
    const R = measCov(u[0], u[1], sR, 1e3 * r);
    const zc: [number, number] = [z[0] + (kf.x[0] - best.truthP[0]) * (u[1] * u[1]) - (kf.x[1] - best.truthP[1]) * u[0] * u[1], z[1] - (kf.x[0] - best.truthP[0]) * u[0] * u[1] + (kf.x[1] - best.truthP[1]) * (u[0] * u[0])];
    kfUpdate(kf, zc, R, kf.t);
  }
  // floor: never surer of range than geometry allows
  const floor = have * re;
  const a2 = kf.P[0] * ux * ux + 2 * kf.P[1] * ux * uy + kf.P[5] * uy * uy;
  if (a2 < floor * floor) {
    const add2 = floor * floor - a2;
    kf.P[0] += add2 * ux * ux; kf.P[1] += add2 * ux * uy; kf.P[4] += add2 * ux * uy; kf.P[5] += add2 * uy * uy;
  }
  return { rho: have, anc };
}

function entityAlive(w: World, id: number): boolean {
  return w.ships.some((s) => s.id === id && s.alive) || w.missiles.some((m) => m.id === id && m.alive) || w.decoys.some((d) => d.id === id && d.alive);
}

/** Identification under strict rules: Hostile needs evidence. */
function identify(w: World, side: 'B' | 'R', tr: Track): void {
  if (tr.kind === 'missile') { tr.ident = 'H'; tr.cls = 'Missile'; return; }
  const s = w.ships.find((x) => x.id === tr.id);
  const d = tr.kind === 'decoy' ? w.decoys.find((x) => x.id === tr.id) : undefined;
  if (d) {
    if (tr.teleDwell >= 60) { tr.ident = 'D'; tr.cls = 'Decoy'; return; }
    if (tr.ident === 'U') tr.ident = 'S';
    tr.cls = d.mimics + '?';
    return;
  }
  if (!s) return;
  const inspected = tr.teleDwell >= 120;
  if (s.side === 'N') {
    tr.ident = 'N'; tr.cls = inspected ? s.cls : 'Freighter?';
    return;
  }
  // enemy ship
  if (tr.ident === 'H') { if (inspected) tr.cls = s.cls; return; }
  // in open war an inspected enemy warship is Hostile; in a crisis (the tutorial) it takes an act:
  // a kick burn, weapons fire, or closing on a neutral with its transponder off
  const war = w.scenario !== 'escort';
  const menacing = inspected && !s.transponder && w.ships.some((n) => n.side === 'N' && n.alive && dist(n.p, s.p) < 5e6);
  const evidence = s.thrusting === 'kick' || (s.lastFire > 0 && w.t - s.lastFire < 600) || menacing || (war && inspected && (!s.spoofing || tr.teleDwell >= 240));
  if (evidence) { tr.ident = 'H'; tr.cls = inspected ? s.cls : 'Warship'; return; }
  if (s.transponder && s.spoofing) { tr.ident = 'N'; tr.cls = 'Freighter?'; return; }
  if (s.transponder) { tr.ident = 'H'; tr.cls = s.cls; return; } // broadcasting a navy ID
  if (tr.ident !== 'S') tr.ident = s.thrusting === 'transit' || tr.q >= 2 ? 'S' : 'U';
}

export function identLabel(i: Ident): string {
  return { U: 'Unknown', N: 'Neutral (claimed)', S: 'Suspect', H: 'Hostile', D: 'Decoy', F: 'Friendly' }[i];
}
export { cos };

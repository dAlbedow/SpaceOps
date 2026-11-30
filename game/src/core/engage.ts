/**
 * Engagement planner (in the spirit of Children of a Dead Earth): for a range of intercept
 * times, what does it cost to meet a contact, how fast will the ships pass each other, and how
 * long will each side spend inside the other's weapon envelopes?
 */
import { DESIGNS, derive, laserIntensity, MISSILES, NAVIES, KICK, ABLATION_THRESHOLD } from './components';
import { log, sqrt } from './dmath';
import { lambert, propagate } from './lambert';
import { Ship, Track, World, Order } from './world';
import { add, dist, norm, scale, sub, unit, V3 } from './vec';
import { laserHeatJ } from './emcon';

export interface EngageOption {
  hours: number;
  dv: number;           // total delta-v for this option (departure, plus matching for standoff)
  ok: boolean;          // within the chosen drive's remaining budget and the solver converged
  closing: number;      // relative speed at the encounter, m/s (0 for a standoff)
  tInOwnLaser: number;  // seconds the target spends inside our useful laser range (pass)
  tInTheirLaser: number;// seconds we spend inside theirs
  coilHit: string;      // qualitative coilgun hit chance at 1,000 km
  heatJ: number;        // main-laser waste heat for the time the target is in reach (standoff: 10 min of fire)
  sinkShare: number;    // heatJ as a fraction of the heat sink's free capacity (over 1: radiators must come out)
  missilesReach: boolean;
  order: Order;
}
export interface EngageReport { options: EngageOption[]; ownReach: number; theirReach: number; theirAssumed: boolean; budget: number; drive: 'kick' | 'transit' }

/** Range at which a laser beats the ablation threshold by a useful margin. */
export function laserReach(beam: number, lambda: number, D: number, need = 2e7): number {
  let lo = 1e3, hi = 1e8;
  for (let i = 0; i < 60; i++) { const m = sqrt(lo * hi); if (laserIntensity(beam, lambda, D, m) > need) lo = m; else hi = m; }
  return lo;
}

function mainLaserReach(cls: string, side: 'B' | 'R'): number {
  const d = DESIGNS[cls];
  if (!d) return 0;
  const main = d.weapons.find((w) => w.kind === 'laser' && w.role === 'main');
  if (!main || main.kind !== 'laser') return 0;
  return laserReach(main.beamW * NAVIES[side].tech.laserBeam, main.lambda, main.aperture);
}

export function engagementPlan(w: World, s: Ship, tr: Track, mode: 'pass' | 'standoff', standoff: number, drive: 'kick' | 'transit'): EngageReport {
  const side = s.side as 'B' | 'R';
  const enemy: 'B' | 'R' = side === 'B' ? 'R' : 'B';
  const ownMain = s.weapons.find((x) => x.def.kind === 'laser' && x.def.role === 'main');
  const ownReach = ownMain && ownMain.def.kind === 'laser' ? laserReach(ownMain.def.beamW * NAVIES[side].tech.laserBeam, ownMain.def.lambda, ownMain.def.aperture) : 0;
  const known = !!DESIGNS[tr.cls] && tr.cls !== 'Freighter';
  const theirReach = known ? mainLaserReach(tr.cls, enemy) : Math.max(...Object.keys(DESIGNS).map((c) => mainLaserReach(c, enemy)));
  const K = KICK[s.design.kick.type];
  const dry = s.mass - s.fusionProp;
  const budget = drive === 'kick' ? K.ve * log(dry / Math.max(1, dry - s.kickProp)) : s.design.fusion ? s.design.fusion.ve * log(s.mass / Math.max(1, s.mass - s.fusionProp)) : 0;
  const accel = drive === 'kick' ? s.der.kickAccel : s.der.transitAccel;
  const cg = s.weapons.find((x) => x.def.kind === 'coilgun');
  const tgtAccel = known ? derive(DESIGNS[tr.cls], NAVIES[enemy].tech).kickAccel : 15;
  const cell = s.weapons.find((x) => x.def.kind === 'missiles' && x.ammo > 0);
  const options: EngageOption[] = [];
  for (const hours of [0.5, 1, 1.5, 2, 3, 4, 6, 8, 12, 18, 24]) {
    const T = hours * 3600;
    const [tp, tv] = propagate(tr.p, tr.v, w.t, T, Math.min(60, T / 50));
    let aim = tp;
    if (mode === 'standoff') aim = add(tp, scale(unit(sub(s.p, tp)), standoff));
    const sol = lambert(s.p, aim, w.t, T);
    const dv1 = norm(sub(sol.v0, s.v));
    const rel = sub(sol.vT, tv);
    const closing = mode === 'pass' ? norm(rel) : 0;
    const dv = dv1 + (mode === 'standoff' ? norm(rel) : 0);
    const burnTime = dv / Math.max(1e-9, accel);
    // a kick burn must be short against the flight; a fusion burn may fill most of it (accelerate, cruise, brake)
    const ok = sol.ok && dv <= budget && burnTime < T * (drive === 'kick' ? 0.3 : 0.8);
    const vc = Math.max(closing, 1);
    let coilHit = '—';
    if (cg && cg.def.kind === 'coilgun') {
      const tof = 1e6 / (cg.def.muzzle + vc);
      const cone = 0.5 * tgtAccel * tof * tof;
      coilHit = cone < 15 ? 'high' : cone < 60 ? 'fair' : cone < 300 ? 'low' : 'very low';
    }
    const missilesReach = !!cell && cell.def.kind === 'missiles' && MISSILES[cell.def.missile].dv > 0;
    const order: Order = mode === 'pass'
      ? { type: 'transfer', ref: { kind: 'track', id: tr.id }, arrive: w.t + T, drive, replan: 0, vReq: sol.v0, ...(drive === 'transit' ? { pass: Math.max(200, closing) } : { through: true }) }
      : { type: 'transfer', ref: { kind: 'track', id: tr.id, offset: sub(aim, tp) }, arrive: w.t + T, drive, replan: 0, vReq: sol.v0 };
    options.push({
      hours, dv, ok, closing,
      tInOwnLaser: mode === 'pass' ? (2 * ownReach) / vc : Infinity,
      tInTheirLaser: mode === 'pass' ? (2 * theirReach) / vc : standoff < theirReach ? Infinity : 0,
      coilHit, missilesReach, order,
      heatJ: 0, sinkShare: 0,
    });
    const o = options[options.length - 1];
    o.heatJ = laserHeatJ(s, mode === 'pass' ? Math.min(o.tInOwnLaser, 3600) : 600);
    o.sinkShare = o.heatJ / Math.max(1, s.design.sinkJ - s.heat);
  }
  return { options, ownReach, theirReach, theirAssumed: !known, budget, drive };
}

export { ABLATION_THRESHOLD, dist };

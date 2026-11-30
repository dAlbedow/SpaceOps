/**
 * Layered armour and subsystem damage (D15). The hit zone comes from the attacker's bearing
 * relative to the target's facing; then the armour stack (outer first); then subsystems.
 * Physics for the armour (energy per square metre), tables for the internals (D14).
 */
import { ARMOUR, Zone } from './components';
import { atan2, PI, sqrt, wrapPi, cos, sin, pow } from './dmath';
import { Rng } from './rng';
import { Ship, SubName, World } from './world';
import { V3 } from './vec';

export const J_PER_POINT = 2e7; // internal damage: one point per 20 MJ that gets through

/** Zone of `s` that faces a source at `from`. */
export function zoneFacing(s: Ship, from: V3): Zone {
  const b = atan2(from[1] - s.p[1], from[0] - s.p[0]);
  const rel = wrapPi(b - s.heading);
  const a = Math.abs(rel);
  if (a < PI / 6) return 'bow';
  if (a > (5 * PI) / 6) return 'aft';
  return rel > 0 ? 'port' : 'stbd';
}

/** Presented cross-section radius (m) seen from `from` (for impact tests). */
export function presentedRadius(s: Ship, from: V3): number {
  const b = atan2(from[1] - s.p[1], from[0] - s.p[0]);
  const rel = wrapPi(b - s.heading);
  const L = s.der.length, R = s.der.radius;
  // area of a cylinder seen at angle rel to its axis: pi R^2 |cos| + 2 R L |sin|
  const A = PI * R * R * Math.abs(cos(rel)) + 2 * R * L * Math.abs(sin(rel));
  return sqrt(A / PI);
}

const ZONE_SUBS: Record<Zone, [SubName, number][]> = {
  bow: [['sensors', 3], ['weapons', 2], ['crew', 1], ['magazine', 1]],
  port: [['weapons', 3], ['tanks', 2], ['crew', 2], ['reactor', 1], ['magazine', 1]],
  stbd: [['weapons', 3], ['tanks', 2], ['crew', 2], ['reactor', 1], ['magazine', 1]],
  aft: [['drive', 3], ['kick', 3], ['tanks', 2], ['reactor', 1]],
};

export interface DamageReport { pts: number; sub?: SubName; penetrated: boolean; radiators?: boolean }

/** Internal damage after penetration. */
function internal(w: World, rng: Rng, s: Ship, zone: Zone, energy: number): DamageReport {
  const pts = energy / J_PER_POINT;
  if (pts <= 0) return { pts: 0, penetrated: false };
  const opts = ZONE_SUBS[zone].filter(([n]) => n !== 'magazine' || s.weapons.some((x) => x.def.kind === 'missiles'));
  let tot = 0; for (const [, wt] of opts) tot += wt;
  let r = rng.next() * tot, sub: SubName = opts[0][0];
  for (const [n, wt] of opts) { r -= wt; if (r <= 0) { sub = n; break; } }
  const hpLoss = pts / 6;
  s.sub[sub] = Math.max(0, s.sub[sub] - hpLoss);
  s.structure -= pts;
  if (sub === 'weapons') {
    const live = s.weapons.filter((x) => x.hp > 0);
    if (live.length) { const x = live[rng.int(live.length)]; x.hp = Math.max(0, x.hp - hpLoss * 1.5); }
  }
  if (sub === 'tanks') {
    const f = Math.min(0.5, hpLoss * 0.5);
    s.fusionProp *= 1 - f; s.kickProp *= 1 - f;
  }
  if (sub === 'crew' && s.crewed) s.crewLoss = Math.min(1, s.crewLoss + hpLoss * 0.3);
  if (sub === 'magazine' && s.sub.magazine < 0.3) {
    // magazine breach: missiles in the cells are lost (kinetic missiles do not detonate)
    for (const x of s.weapons) if (x.def.kind === 'missiles') x.ammo = Math.floor(x.ammo * 0.5);
  }
  return { pts, sub, penetrated: true };
}

/** Radiator panels are outside the armour: impacts on a side may hit them first. */
function radiatorHit(s: Ship, zone: Zone, rng: Rng, frac: number): boolean {
  if (!s.radiators || (zone !== 'port' && zone !== 'stbd') || s.radArea <= 0) return false;
  if (!rng.chance(0.5)) return false;
  s.radArea = Math.max(0, s.radArea - s.design.radiatorM2 * frac);
  s.sub.radiators = s.radArea / s.design.radiatorM2;
  return true;
}

/** Kinetic impact of mass m (kg) at relative speed u (m/s). */
export function kineticHit(w: World, rng: Rng, s: Ship, from: V3, m: number, u: number): DamageReport {
  const zone = zoneFacing(s, from);
  if (radiatorHit(s, zone, rng, m < 0.1 ? 0.01 : 0.06)) return { pts: 0, penetrated: false, radiators: true };
  // sensor apertures sit outside the armour, mostly on the bow
  if (rng.chance(zone === 'bow' ? 0.04 : 0.01)) s.sub.sensors = Math.max(0, s.sub.sensors - (m < 0.1 ? 0.03 : 0.15));
  const E = 0.5 * m * u * u;
  const rp = pow((3 * m) / (4 * PI * 8000), 1 / 3); // dense penetrator radius
  const area = PI * (1.5 * rp) * (1.5 * rp);
  let dens = E / area;
  const layers = s.design.armour[zone];
  const thick = s.karmour[zone];
  for (let i = 0; i < layers.length; i++) {
    const M = ARMOUR[layers[i].kind];
    const res = thick[i] * M.rho * M.kinetic;
    if (dens <= res) {
      thick[i] = Math.max(0, thick[i] - (dens * area) / (M.rho * M.kinetic * s.der.zoneArea[zone] * 0.02));
      return { pts: 0, penetrated: false };
    }
    dens -= res;
    thick[i] = Math.max(0, thick[i] - (res * area) / (M.rho * M.kinetic * s.der.zoneArea[zone] * 0.02));
    if (layers[i].kind === 'whipple') dens /= m < 0.1 ? 10 : 2;
  }
  return internal(w, rng, s, zone, dens * area);
}

/** Laser fluence (J/m^2) on the zone facing the laser; spot area (m^2) sets the hole size. */
export function laserHit(w: World, rng: Rng, s: Ship, from: V3, fluence: number, spot: number): DamageReport {
  const zone = zoneFacing(s, from);
  // radiators facing the beam burn quickly (thin panels)
  if (s.radiators && (zone === 'port' || zone === 'stbd') && s.radArea > 0) {
    const burnt = Math.min(s.radArea, (fluence * spot) / 2e7 * 4); // 20 MJ/m^2 kills a panel section
    s.radArea -= burnt * 0.5;
    s.sub.radiators = s.radArea / s.design.radiatorM2;
  }
  const res = s.armour[zone];
  let f = fluence;
  for (let i = 0; i < res.length && f > 0; i++) {
    const take = Math.min(res[i], f);
    res[i] -= take; f -= take;
  }
  if (f <= 0) return { pts: 0, penetrated: false };
  return internal(w, rng, s, zone, f * spot); // fluence x spot area = beam energy that got through
}

/** True if the ship can still fight (any working weapon with ammunition). */
export function armed(s: Ship): boolean {
  if (!s.alive) return false;
  return s.weapons.some((x) => x.hp > 0.3 && (x.def.kind === 'laser' ? s.sub.reactor > 0.3 && x.def.role === 'main' : x.ammo > 0 && x.def.kind !== 'flak'));
}

export function mobile(s: Ship): boolean { return s.alive && (s.sub.drive > 0.3 || s.sub.kick > 0.3); }

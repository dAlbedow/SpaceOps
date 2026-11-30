/**
 * Component catalogue and ship designer (D4). A design lists components; derive() computes
 * mass, both delta-v budgets, accelerations, power and heat closure, signatures and point cost
 * from physics (rocket equation, Stefan-Boltzmann, diffraction). Values are illustrative 2250s
 * numbers, SI units throughout.
 *
 * Correction to the v0.2 design draft: a fusion drive with exhaust velocity 300 km/s needs a
 * specific power of tens of kW/kg to push a warship at several milli-g (a = 2 P / (ve m)), so
 * the catalogue uses 30-60 kW/kg rather than 1-5 kW/kg.
 */
import { G0 } from './constants';
import { log, PI, sqrt } from './dmath';
import { irIntensity, radiatorFlux } from './physics';

export type Zone = 'bow' | 'port' | 'stbd' | 'aft';
export const ZONES: Zone[] = ['bow', 'port', 'stbd', 'aft'];
export type ArmourKind = 'ablative' | 'whipple' | 'bulk';

/** Material data: density (kg/m^3), energy per kg to remove it by laser and by impact (J/kg). */
export const ARMOUR: Record<ArmourKind, { rho: number; laser: number; kinetic: number; label: string }> = {
  ablative: { rho: 1800, laser: 6e7, kinetic: 3.3e5, label: 'Ablative carbon (anti-laser)' },
  whipple: { rho: 150, laser: 1e7, kinetic: 6.7e5, label: 'Whipple spaced layer (anti-fragment)' },
  bulk: { rho: 4000, laser: 1.5e7, kinetic: 2e6, label: 'Bulk ceramic-steel plate' },
};
export interface Layer { kind: ArmourKind; t: number }

export type HullSize = 'S' | 'M' | 'L' | 'XL';
export const HULLS: Record<HullSize, { mass: number; length: number; radius: number; slew: number; cost: number }> = {
  S: { mass: 30e3, length: 25, radius: 3, slew: 0.12, cost: 20 },
  M: { mass: 150e3, length: 70, radius: 7, slew: 0.05, cost: 60 },
  L: { mass: 400e3, length: 120, radius: 10, slew: 0.025, cost: 140 },
  XL: { mass: 900e3, length: 180, radius: 14, slew: 0.012, cost: 300 },
};

export type WeaponDef =
  | { kind: 'laser'; name: string; beamW: number; lambda: number; aperture: number; role: 'main' | 'pd'; eff: number }
  | { kind: 'coilgun'; name: string; slugKg: number; muzzle: number; rof: number; ammo: number }
  | { kind: 'flak'; name: string; range: number; pk: number; rof: number; ammo: number }
  | { kind: 'missiles'; name: string; cells: number; missile: MissileType };

export type MissileType = 'lance' | 'sparrow' | 'glaive' | 'pike' | 'harrier' | 'wisp';
/**
 * Seekers. 'ir': passive infrared, locks the brightest thing near the aim point (decoys work).
 * 'imaging': imaging infrared, narrower field; inside IMAGING_RANGE it resolves shape and ignores
 * decoys. 'sal': semi-active lidar, homes on lidar light reflected from the target; it needs a
 * friendly ship illuminating the target with its lidar (which the enemy hears), and IR decoys
 * do not fool it.
 */
export type SeekerKind = 'ir' | 'imaging' | 'sal';
export const IMAGING_RANGE = 5e5; // m: imaging seekers see through decoys inside this range
export interface MissileSpec {
  name: string; mass: number; dv: number; accel: number; ve: number; warhead: 'htk' | 'frag' | 'none';
  shieldJm2: number; hp: number; fragments: number; fragKg: number; seekerNei: number; cost: number; fuze: number;
  seeker?: SeekerKind;           // default 'ir'
  fov?: number;                  // cosine of the seeker half-angle (default 0.985: 10 degrees)
  decoys?: number;               // decoys released at the start of the sprint (default 2)
  /** Two-stage: at the sprint the bus drops away and a kill vehicle with its own delta-v goes on. */
  kv?: { mass: number; dv: number; accel: number; shieldJm2: number };
  dummyOnly?: boolean;           // a decoy missile: no warhead, made to look like another missile
  sigK?: number;                 // boost-plume brightness multiplier (a decoy missile mimics a bigger one)
  note?: string;                 // one line for the player
}

export const MISSILES: Record<MissileType, MissileSpec> = {
  lance: { name: 'Lance hit-to-kill', mass: 450, dv: 6000, accel: 20 * G0, ve: 4500, warhead: 'htk', shieldJm2: 8e9, hp: 1, fragments: 0, fragKg: 0, seekerNei: 2e-12, cost: 3.0, fuze: 0,
    note: 'Single stage. Spends its reserve on the closing sprint: deadly on slow targets, can run short of divert on crossing ones.' },
  sparrow: { name: 'Sparrow fragmentation', mass: 250, dv: 5000, accel: 25 * G0, ve: 4500, warhead: 'frag', shieldJm2: 4e9, hp: 1, fragments: 1500, fragKg: 0.03, seekerNei: 4e-12, cost: 1.6, fuze: 1500,
    note: 'Bursts 1.5 km short into 1,500 fragments: forgiving of aim, weak against armour.' },
  glaive: { name: 'Glaive two-stage', mass: 700, dv: 5000, accel: 15 * G0, ve: 4500, warhead: 'htk', shieldJm2: 8e9, hp: 1, fragments: 0, fragKg: 0, seekerNei: 2e-12, cost: 4.5, fuze: 0,
    kv: { mass: 120, dv: 2500, accel: 40 * G0, shieldJm2: 3e9 },
    note: 'A bus carries a 120 kg kill vehicle to the sprint, then drops away: 2.5 km/s of divert kept for the end game. The kill vehicle is softer under lasers.' },
  pike: { name: 'Pike imaging-IR', mass: 450, dv: 6000, accel: 20 * G0, ve: 4500, warhead: 'htk', shieldJm2: 8e9, hp: 1, fragments: 0, fragKg: 0, seekerNei: 2e-12, cost: 4.0, fuze: 0,
    seeker: 'imaging', fov: 0.996,
    note: 'Imaging seeker: inside 500 km it sees shapes and ignores decoys. Narrow field (5 degrees): needs a good solution.' },
  harrier: { name: 'Harrier semi-active', mass: 250, dv: 5000, accel: 25 * G0, ve: 4500, warhead: 'frag', shieldJm2: 4e9, hp: 1, fragments: 1500, fragKg: 0.03, seekerNei: 4e-12, cost: 2.0, fuze: 1500,
    seeker: 'sal', decoys: 0,
    note: 'Homes on lidar light reflected from the target: a friendly ship must keep its lidar on it to the end (and be heard). Ignores IR decoys.' },
  wisp: { name: 'Wisp decoy missile', mass: 120, dv: 4000, accel: 20 * G0, ve: 4500, warhead: 'none', shieldJm2: 1e9, hp: 1, fragments: 0, fragKg: 0, seekerNei: 4e-12, cost: 0.5, fuze: 0,
    dummyOnly: true, decoys: 0, sigK: 3.75,
    note: 'No warhead. Its plume is made to look like a Lance in boost: mixed into a salvo it draws point-defence fire.' },
};

/** The spec a missile flies with now: the kill vehicle's after staging. */
export function missileNow(mtype: MissileType, stage?: number): MissileSpec {
  const M = MISSILES[mtype];
  if (stage === 2 && M.kv) return { ...M, mass: M.kv.mass, dv: M.kv.dv, accel: M.kv.accel, shieldJm2: M.kv.shieldJm2 };
  return M;
}

export interface Design {
  cls: string;                // class name
  role: string;
  hull: HullSize;
  crewed: boolean;
  fusion: { jetW: number; ve: number; propKg: number } | null;
  kick: { type: 'fission' | 'chem'; thrust: number; propKg: number };
  reactorWe: number;          // electrical output, W
  radiatorM2: number;         // two-sided deployable panels
  radiatorT: number;          // K
  sinkJ: number;              // heat-sink capacity, J
  armour: Record<Zone, Layer[]>;
  telescope: number;          // aperture, m
  lidarW: number;
  weapons: WeaponDef[];
  decoys: number;
  drones: number;
  transponder: string;        // what it broadcasts by default
}

export interface Tech {
  fusionSpecW: number; // W per kg of fusion drive
  sensorAperture: number;
  missileCost: number;
  droneCost: number;
  laserBeam: number;
  datalink: 'mesh' | 'hub';
}

/** Kick-stage engines. */
export const KICK = {
  fission: { ve: 9000, tw: 12, tankFrac: 0.15, plumeFrac: 0.02, label: 'Fission-thermal kick stage' },
  chem: { ve: 4500, tw: 60, tankFrac: 0.06, plumeFrac: 0.03, label: 'Methalox kick stage' },
};

export interface Derived {
  dryKg: number; wetKg: number;
  massBreakdown: Record<string, number>;
  transitDv: number; kickDv: number;
  transitAccel: number; kickAccel: number;
  gLimit: number;
  slew: number;
  powerDemandW: number; reactorWe: number;
  wasteW: number; rejectW: number; coldRunS: number;
  sigCold: number; sigWarm: number; sigBurn: number; sigKick: number;
  zoneArea: Record<Zone, number>;
  length: number; radius: number;
  cost: number;
  laserKillZone: number; // range at which the main laser burns a Lance shield in 10 s (m)
  notes: string[];
}

export function zoneAreas(h: HullSize): Record<Zone, number> {
  const H = HULLS[h];
  const end = PI * H.radius * H.radius;
  const side = H.length * H.radius * 2;
  return { bow: end, port: side, stbd: side, aft: end };
}

/** Below this intensity a carbon surface re-radiates the heat instead of ablating (W/m^2). */
export const ABLATION_THRESHOLD = 8e6;

export function laserIntensity(beamW: number, lambda: number, aperture: number, range: number, jitter = 4e-8): number {
  const w = 1.22 * lambda * range / aperture;
  const j = jitter * range;
  const r2 = w * w + j * j;
  return beamW / (PI * r2);
}

export function derive(d: Design, tech: Tech): Derived {
  const H = HULLS[d.hull];
  const notes: string[] = [];
  const m: Record<string, number> = {};
  m.hull = H.mass;
  m.crew = d.crewed ? H.mass * 0.12 : H.mass * 0.03;
  m.fusionDrive = d.fusion ? d.fusion.jetW / tech.fusionSpecW : 0;
  m.fusionTanks = d.fusion ? d.fusion.propKg * 0.05 : 0;
  const K = KICK[d.kick.type];
  m.kickEngine = d.kick.thrust / (K.tw * G0);
  m.kickTanks = d.kick.propKg * K.tankFrac;
  m.reactor = d.reactorWe / 5000; // 5 kW(e)/kg
  m.radiators = d.radiatorM2 * 3;
  m.heatSink = d.sinkJ / 4e6;
  const za = zoneAreas(d.hull);
  let arm = 0;
  for (const z of ZONES) for (const L of d.armour[z]) arm += za[z] * L.t * ARMOUR[L.kind].rho;
  m.armour = arm;
  const ap = d.telescope * tech.sensorAperture;
  m.sensors = 4000 + 8000 * ap * ap + d.lidarW / 500;
  let wpn = 0, mag = 0, demand = 0, wasteW = 0;
  for (const w of d.weapons) {
    if (w.kind === 'laser') {
      const beam = w.beamW * tech.laserBeam;
      wpn += beam / 2000 * (1 / w.eff) * 0.3 + 3000 * w.aperture * w.aperture;
      demand += beam / w.eff;
      wasteW += beam / w.eff - beam;
    } else if (w.kind === 'coilgun') {
      const e = 0.5 * w.slugKg * w.muzzle * w.muzzle;
      wpn += 15000 + e * w.rof / 4000;
      mag += w.slugKg * w.ammo;
      demand += e * w.rof / 0.5;
      wasteW += e * w.rof;
    } else if (w.kind === 'flak') {
      wpn += 6000; mag += 2 * w.ammo; demand += 2e6; wasteW += 1e6;
    } else {
      const M = MISSILES[w.missile];
      wpn += w.cells * M.mass * 0.15;
      mag += w.cells * M.mass;
    }
  }
  m.weapons = wpn;
  m.magazines = mag;
  m.ew = d.decoys * 1500 + d.drones * 15000;
  const dry = Object.values(m).reduce((a, b) => a + b, 0);
  const fusionProp = d.fusion ? d.fusion.propKg : 0;
  const wet = dry + fusionProp + d.kick.propKg;
  m.fusionPropellant = fusionProp;
  m.kickPropellant = d.kick.propKg;
  const transitDv = d.fusion ? d.fusion.ve * log(wet / (wet - fusionProp)) : 0;
  const kickDv = K.ve * log((wet - fusionProp) / (wet - fusionProp - d.kick.propKg));
  const transitThrust = d.fusion ? 2 * d.fusion.jetW / d.fusion.ve : 0;
  const transitAccel = transitThrust / wet;
  let kickAccel = d.kick.thrust / wet;
  const gLimit = d.crewed ? 3 * G0 : 30 * G0;
  if (kickAccel > gLimit) { notes.push('Kick thrust throttled to the crew g-limit'); kickAccel = gLimit; }
  const idleWaste = d.reactorWe * 0.15 + (d.crewed ? 2e6 : 2e5);
  const reject = d.radiatorM2 * 2 * radiatorFlux(d.radiatorT);
  const frac = demand > 0 ? Math.min(1, d.reactorWe / demand) : 0;
  const combatWaste = 1.5 * Math.min(demand, d.reactorWe) + wasteW * frac + idleWaste;
  if (demand > d.reactorWe * 1.0001) notes.push(`Weapons need ${(demand / 1e6).toFixed(0)} MW(e), reactor gives ${(d.reactorWe / 1e6).toFixed(0)} MW(e): fire rate is power-limited`);
  if (combatWaste > reject) notes.push('Radiators cannot reject full-load waste heat: sustained fire fills the heat sink');
  const coldRunS = d.sinkJ / idleWaste;
  const hullArea = za.port * 2 + za.bow * 2;
  const sigCold = irIntensity(180, hullArea * 0.25);
  const sigWarm = sigCold + irIntensity(d.radiatorT, d.radiatorM2 * 2) * 0.5;
  const sigBurn = sigWarm + (d.fusion ? 0.02 * d.fusion.jetW / (4 * PI) : 0);
  const sigKick = sigWarm + K.plumeFrac * 0.5 * d.kick.thrust * K.ve / (4 * PI);
  // point cost: hardware tonnage by category plus capability terms
  let cost = H.cost + (d.crewed ? 20 : 0);
  cost += m.fusionDrive / 1e4 * 6 + transitDv / 1e4 * 4;
  cost += kickDv / 500 * 3 + kickAccel / G0 * 4;
  cost += d.reactorWe / 1e7 * 3 + d.radiatorM2 / 200 + d.sinkJ / 2e10;
  cost += m.armour / 2e4;
  cost += ap * ap * 12 + d.lidarW / 2e5;
  for (const w of d.weapons) {
    if (w.kind === 'laser') cost += (w.beamW * tech.laserBeam / 1e6) * (w.role === 'main' ? 3 : 4) * (0.5 + w.aperture * 0.5) * (350e-9 / w.lambda);
    else if (w.kind === 'coilgun') cost += 0.5 * w.slugKg * w.muzzle * w.muzzle * w.rof / 2e7;
    else if (w.kind === 'flak') cost += 12;
    else cost += w.cells * MISSILES[w.missile].cost * tech.missileCost;
  }
  cost += d.decoys * 1.5 + d.drones * 12 * tech.droneCost;
  if (!d.crewed) cost *= 0.8;
  let killZone = 0;
  const main = d.weapons.find((w) => w.kind === 'laser' && w.role === 'main') as Extract<WeaponDef, { kind: 'laser' }> | undefined;
  if (main) {
    const need = MISSILES.lance.shieldJm2 / 10 + ABLATION_THRESHOLD;
    let lo = 1e3, hi = 1e8;
    for (let i = 0; i < 80; i++) { const mid = sqrt(lo * hi); if (laserIntensity(main.beamW * tech.laserBeam, main.lambda, main.aperture, mid) > need) lo = mid; else hi = mid; }
    killZone = lo;
  }
  return {
    dryKg: dry, wetKg: wet, massBreakdown: m, transitDv, kickDv, transitAccel, kickAccel, gLimit,
    slew: H.slew, powerDemandW: demand, reactorWe: d.reactorWe, wasteW: combatWaste, rejectW: reject, coldRunS,
    sigCold, sigWarm, sigBurn, sigKick, zoneArea: za, length: H.length, radius: H.radius, cost: Math.round(cost), laserKillZone: killZone, notes,
  };
}

// ------------------------------------------------------------ navies (renamed blocs, D17)
export type Side = 'B' | 'R' | 'N';
export interface Navy { side: Side; name: string; short: string; doctrine: string; tech: Tech; blurb: string; color: string }

export const NAVIES: Record<'B' | 'R', Navy> = {
  B: {
    side: 'B', name: 'Atlantic Federation Space Force — Cislunar Fleet', short: 'Atlantic Federation',
    doctrine: 'Needle + Wall', color: '#5aa9ff',
    blurb: 'A loosely US-inspired bloc. Best sensor network and big laser ships powered from GEO; spread thin guarding fragile infrastructure; low tolerance for losses.',
    tech: { fusionSpecW: 45e3, sensorAperture: 1.5, missileCost: 1.0, droneCost: 1.0, laserBeam: 1.2, datalink: 'mesh' },
  },
  R: {
    side: 'R', name: 'Meridian Commonwealth Lunar Fleet', short: 'Meridian Commonwealth',
    doctrine: 'Swarm + Salvo', color: '#ff7a59',
    blurb: 'A loosely China-inspired bloc. Lunar industry and a mass driver give cheap missiles and drones; barges are bright and slow; strict ROE inside cislunar space.',
    tech: { fusionSpecW: 35e3, sensorAperture: 1.0, missileCost: 0.6, droneCost: 0.6, laserBeam: 1.0, datalink: 'hub' },
  },
};
export const NEUTRAL_TECH: Tech = { fusionSpecW: 40e3, sensorAperture: 1, missileCost: 1, droneCost: 1, laserBeam: 1, datalink: 'hub' };

const L = (kind: ArmourKind, t: number): Layer => ({ kind, t });
const noArmour = (): Record<Zone, Layer[]> => ({ bow: [], port: [], stbd: [], aft: [] });

export const DESIGNS: Record<string, Design> = {
  Constellation: {
    cls: 'Constellation', role: 'Laser cruiser', hull: 'L', crewed: true,
    fusion: { jetW: 9e9, ve: 3e5, propKg: 80e3 },
    kick: { type: 'fission', thrust: 2.4e7, propKg: 300e3 },
    reactorWe: 1.0e8, radiatorM2: 1600, radiatorT: 950, sinkJ: 3e11,
    armour: { bow: [L('ablative', 0.06), L('whipple', 0.3), L('bulk', 0.12)], port: [L('ablative', 0.02), L('whipple', 0.2), L('bulk', 0.04)], stbd: [L('ablative', 0.02), L('whipple', 0.2), L('bulk', 0.04)], aft: [L('whipple', 0.2)] },
    telescope: 2, lidarW: 2e6,
    weapons: [
      { kind: 'laser', name: 'UV main laser', beamW: 6e6, lambda: 300e-9, aperture: 2.5, role: 'main', eff: 0.3 },
      { kind: 'laser', name: 'PD laser A', beamW: 2e6, lambda: 350e-9, aperture: 1, role: 'pd', eff: 0.3 },
      { kind: 'laser', name: 'PD laser B', beamW: 2e6, lambda: 350e-9, aperture: 1, role: 'pd', eff: 0.3 },
      { kind: 'flak', name: 'Flak coilgun', range: 60e3, pk: 0.2, rof: 1, ammo: 400 },
      { kind: 'missiles', name: 'Lance cells', cells: 8, missile: 'lance' },
    ],
    decoys: 4, drones: 0, transponder: 'AFS Constellation',
  },
  Halyard: {
    cls: 'Halyard', role: 'Coilgun frigate', hull: 'M', crewed: true,
    fusion: { jetW: 4e9, ve: 3e5, propKg: 40e3 },
    kick: { type: 'chem', thrust: 1.8e7, propKg: 180e3 },
    reactorWe: 1e8, radiatorM2: 900, radiatorT: 900, sinkJ: 1.2e11,
    armour: { bow: [L('ablative', 0.04), L('whipple', 0.3), L('bulk', 0.1)], port: [L('ablative', 0.015), L('whipple', 0.15), L('bulk', 0.03)], stbd: [L('ablative', 0.015), L('whipple', 0.15), L('bulk', 0.03)], aft: [L('whipple', 0.15)] },
    telescope: 1.2, lidarW: 1e6,
    weapons: [
      { kind: 'coilgun', name: 'Spinal coilgun', slugKg: 1, muzzle: 20e3, rof: 0.25, ammo: 300 },
      { kind: 'laser', name: 'PD laser', beamW: 2e6, lambda: 350e-9, aperture: 1, role: 'pd', eff: 0.3 },
      { kind: 'flak', name: 'Flak coilgun', range: 60e3, pk: 0.2, rof: 1, ammo: 300 },
      { kind: 'missiles', name: 'Lance cells', cells: 6, missile: 'lance' },
    ],
    decoys: 3, drones: 0, transponder: 'AFS Halyard',
  },
  Watchman: {
    cls: 'Watchman', role: 'Picket drone', hull: 'S', crewed: false,
    fusion: { jetW: 6e8, ve: 3e5, propKg: 3e3 },
    kick: { type: 'chem', thrust: 1.5e6, propKg: 12e3 },
    reactorWe: 4e6, radiatorM2: 120, radiatorT: 800, sinkJ: 1e10,
    armour: { bow: [L('whipple', 0.05)], port: [], stbd: [], aft: [] },
    telescope: 1.0, lidarW: 3e5, weapons: [], decoys: 1, drones: 0, transponder: 'AFS picket',
  },
  Ridgeback: {
    cls: 'Ridgeback', role: 'Laser destroyer', hull: 'M', crewed: true,
    fusion: { jetW: 4e9, ve: 3e5, propKg: 40e3 },
    kick: { type: 'chem', thrust: 1.6e7, propKg: 170e3 },
    reactorWe: 5e7, radiatorM2: 800, radiatorT: 900, sinkJ: 1e11,
    armour: { bow: [L('ablative', 0.05), L('whipple', 0.25), L('bulk', 0.08)], port: [L('ablative', 0.01), L('whipple', 0.15), L('bulk', 0.03)], stbd: [L('ablative', 0.01), L('whipple', 0.15), L('bulk', 0.03)], aft: [L('whipple', 0.1)] },
    telescope: 1.0, lidarW: 1e6,
    weapons: [
      { kind: 'laser', name: 'Main laser', beamW: 6e6, lambda: 350e-9, aperture: 2.5, role: 'main', eff: 0.3 },
      { kind: 'laser', name: 'PD laser A', beamW: 2e6, lambda: 350e-9, aperture: 1, role: 'pd', eff: 0.3 },
      { kind: 'laser', name: 'PD laser B', beamW: 2e6, lambda: 350e-9, aperture: 1, role: 'pd', eff: 0.3 },
      { kind: 'flak', name: 'Flak coilgun', range: 60e3, pk: 0.2, rof: 1, ammo: 300 },
      { kind: 'missiles', name: 'Sparrow cells', cells: 12, missile: 'sparrow' },
    ],
    decoys: 3, drones: 0, transponder: 'MCS Ridgeback',
  },
  Kestrel: {
    cls: 'Kestrel', role: 'Missile barge', hull: 'L', crewed: true,
    fusion: { jetW: 3.3e9, ve: 3e5, propKg: 60e3 },
    kick: { type: 'chem', thrust: 7e6, propKg: 150e3 },
    reactorWe: 2e7, radiatorM2: 500, radiatorT: 850, sinkJ: 6e10,
    armour: { bow: [L('ablative', 0.02), L('whipple', 0.15)], port: [L('whipple', 0.1)], stbd: [L('whipple', 0.1)], aft: [L('whipple', 0.1)] },
    telescope: 0.8, lidarW: 5e5,
    weapons: [
      { kind: 'laser', name: 'PD laser', beamW: 2e6, lambda: 350e-9, aperture: 1, role: 'pd', eff: 0.3 },
      { kind: 'missiles', name: 'Lance cells', cells: 20, missile: 'lance' },
      { kind: 'missiles', name: 'Sparrow cells', cells: 16, missile: 'sparrow' },
    ],
    decoys: 4, drones: 0, transponder: 'MCS Kestrel',
  },
  Mote: {
    cls: 'Mote', role: 'Swarm drone (mass-driver launched)', hull: 'S', crewed: false,
    fusion: null,
    kick: { type: 'chem', thrust: 2e6, propKg: 12e3 },
    reactorWe: 2e6, radiatorM2: 40, radiatorT: 700, sinkJ: 5e9,
    armour: { bow: [L('whipple', 0.05)], port: [], stbd: [], aft: [] },
    telescope: 0.4, lidarW: 0,
    weapons: [{ kind: 'missiles', name: 'Sparrow cells', cells: 3, missile: 'sparrow' }],
    decoys: 1, drones: 0, transponder: '',
  },
  Cutter: {
    cls: 'Cutter', role: 'Boarding cutter', hull: 'S', crewed: true,
    fusion: { jetW: 3e9, ve: 3e5, propKg: 8e3 }, // a racing drive: tens of milli-g
    kick: { type: 'chem', thrust: 2.2e6, propKg: 20e3 },
    reactorWe: 8e6, radiatorM2: 150, radiatorT: 800, sinkJ: 1.5e10,
    armour: { bow: [L('ablative', 0.02), L('whipple', 0.15), L('bulk', 0.03)], port: [L('whipple', 0.08)], stbd: [L('whipple', 0.08)], aft: [] },
    telescope: 0.5, lidarW: 2e5,
    weapons: [
      { kind: 'laser', name: 'PD laser', beamW: 1e6, lambda: 350e-9, aperture: 0.8, role: 'pd', eff: 0.3 },
      { kind: 'missiles', name: 'Sparrow cells', cells: 2, missile: 'sparrow' },
    ],
    decoys: 2, drones: 0, transponder: '',
  },
  Tanker: {
    cls: 'Tanker', role: 'Fast propellant tanker', hull: 'L', crewed: true,
    fusion: { jetW: 1.2e10, ve: 3e5, propKg: 60e3 },
    kick: { type: 'chem', thrust: 3e6, propKg: 20e3 },
    reactorWe: 2e7, radiatorM2: 600, radiatorT: 800, sinkJ: 2e10,
    armour: { bow: [], port: [], stbd: [], aft: [] }, telescope: 0.3, lidarW: 0, weapons: [], decoys: 0, drones: 0, transponder: 'Tanker',
  },
  Freighter: {
    cls: 'Freighter', role: 'Civil bulk freighter', hull: 'L', crewed: true,
    fusion: { jetW: 5e9, ve: 3e5, propKg: 80e3 },
    kick: { type: 'chem', thrust: 3e6, propKg: 20e3 },
    reactorWe: 2e7, radiatorM2: 600, radiatorT: 800, sinkJ: 2e10,
    armour: noArmour(), telescope: 0.3, lidarW: 0, weapons: [], decoys: 0, drones: 0, transponder: 'Freighter',
  },
};

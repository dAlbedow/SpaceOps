/** World state: plain JSON-serialisable data, so save/load and replays are exact. */
import { Rail } from './bodies';
import { Design, Derived, Side, WeaponDef, Zone, MissileType } from './components';
import { V3 } from './vec';
import type { KF } from './kalman';

export type SubName = 'drive' | 'kick' | 'reactor' | 'radiators' | 'sensors' | 'tanks' | 'crew' | 'magazine' | 'weapons';
export const SUBS: SubName[] = ['drive', 'kick', 'reactor', 'radiators', 'sensors', 'tanks', 'crew', 'magazine', 'weapons'];

export type RefPoint =
  | { kind: 'lpoint'; point: 'L1' | 'L2' | 'L3' | 'L4' | 'L5'; offset?: V3 }
  | { kind: 'ent'; id: number; offset?: V3 }
  | { kind: 'track'; id: number; offset?: V3 };

export type DriveSel = 'transit' | 'kick';

export type Order =
  | { type: 'doctrine' }                                   // AI autopilot for this ship's role
  | { type: 'coast' }
  | { type: 'hold'; ref: RefPoint; drive: DriveSel }        // station-keep
  | { type: 'transfer'; ref: RefPoint; arrive: number; drive: DriveSel; replan: number; vReq?: V3; via?: V3; viaT?: number; pass?: number; through?: boolean } // Lambert-guided transfer
  | { type: 'burn'; dir: V3; dv: number; drive: DriveSel }  // fixed-direction burn, now
  | { type: 'node'; t: number; dir: V3; dv: number; drive: DriveSel } // maneuver node: coast, turn, then burn at t
  | { type: 'evade' };

export type WeaponMode = 'auto' | 'manual' | 'pd-self' | 'pd-area' | 'hold';
export interface WeaponState {
  def: WeaponDef;
  mode: WeaponMode;      // auto: doctrine; manual: only the assigned target; PD modes: missiles only
  cool: number;          // seconds until ready
  target: number | null; // truth id it is engaging now
  assigned?: number | null; // target the player assigned (manual mode)
  ammo: number;          // slugs, flak rounds or missiles left
  dwell: number;         // laser: seconds on current target
  hp: number;            // 0..1
}

/** Emission posture (v0.4): see emcon.ts. 'custom' = the player's own radiator/lidar toggles. */
export type Posture = 'dark' | 'quiet' | 'active' | 'battle' | 'custom';

export interface Ship {
  id: number; side: Side; name: string; cls: string; crewed: boolean;
  design: Design; der: Derived;
  p: V3; v: V3; heading: number;
  alive: boolean; killed: boolean; // killed = destroyed; alive false also when removed
  mass: number; fusionProp: number; kickProp: number;
  heat: number;                 // J in the heat sink
  radiators: boolean; lidar: boolean;
  transponder: string;          // broadcast identity, '' = silent
  spoofing: boolean;            // broadcasting a false identity
  armour: Record<Zone, number[]>;   // remaining resistance per layer for lasers, J/m^2 (outer first)
  karmour: Record<Zone, number[]>;  // remaining thickness per layer, m (impact model)
  sub: Record<SubName, number>; // 0..1
  structure: number;            // points
  structureMax: number;
  radArea: number;              // surviving radiator area, m^2
  weapons: WeaponState[];
  decoys: number;
  order: Order;
  roe: 'hold' | 'tight' | 'free';
  role: string;                 // doctrine role: defend, picket, reinforce, strike, screen, mimic, civil
  thrusting: '' | 'transit' | 'kick';
  accel: V3;                    // last commanded acceleration (for display)
  tele: number | null;          // track id the telescope is cued on
  lastFire: number;             // time it last fired (reveals it)
  crewLoss: number;             // fraction of crew lost
  dest?: number;                // civil: destination ent id
  goT?: number;                 // AI: time to start the attack
  arriveT?: number;             // AI: planned arrival
  mimicUntil?: number;          // AI: keep up the disguise until this range
  station?: RefPoint;           // AI: where this ship belongs
  via?: V3; viaT?: number;      // AI: flyby waypoint for the shadow approach
  auto: Order;                  // what the doctrine autopilot is flying (used while order is 'doctrine')
  phase: string;                // doctrine phase, shown to the player
  nextSalvo: number; nextDecoy: number;
  autoDecoy: boolean;           // drop decoys automatically when missiles are close
  avoidUntil?: number; avoidDir?: V3; avoidCheck?: number; // terrain avoidance
  posture: Posture;             // emission posture
  postureBy: 'auto' | 'player'; // who set it: the doctrine AI re-sets 'auto' postures
  rules: { missile: boolean; sink: boolean; hit: boolean }; // break-silence rules
  broken: { missile?: number; sink?: number; hit?: number }; // rules that fired (game time), until the posture is set again
  edgeOn: number | null;        // track id to hold the bow (radiators edge-on) toward while coasting
  lastStructure: number;        // for the 'hit' rule
  pingUntil?: number;           // v0.5: lidar on for one look (a ping)
  pingPrev?: boolean;           // v0.5: lidar state to restore after a ping in CUSTOM posture
  tdp?: V3; tdv?: V3;           // v0.5: displacement and velocity from thrust alone (parallax for angles-only tracking)
}

export interface Missile {
  id: number; side: 'B' | 'R'; mtype: MissileType; launcher: number;
  p: V3; v: V3; dv: number; alive: boolean;
  target: number;   // truth id assigned (the launcher's track id)
  aim: V3;          // last estimated target position
  aimV: V3;
  seeker: number | null; // what the seeker is actually locked on
  t0: number; fluence: number; boost: number; lost?: number;
  tot?: number;       // planned time on target: the missile paces its cruise speed to arrive then
  dummy?: boolean;    // a decoy released by a missile: same look, no warhead
  released?: boolean; // has this missile released its decoys yet
  stage?: number;     // two-stage missiles: 2 once the kill vehicle is on its own
}

export interface Slug { id: number; side: 'B' | 'R'; shooter: number; p: V3; v: V3; m: number; die: number }
export interface Decoy { id: number; side: 'B' | 'R'; parent: number; mimics: string; p: V3; v: V3; die: number; sig: number; alive: boolean }

export interface Structure {
  id: number; side: Side; name: string; kind: 'depot' | 'array' | 'habitat' | 'terminal';
  rail: Rail; p: V3; v: V3; hp: number; noStrike: boolean; radius: number;
}

export type Ident = 'U' | 'N' | 'S' | 'H' | 'D' | 'F';
export interface Track {
  id: number;          // truth id (hidden from the player except through the track)
  kind: 'ship' | 'missile' | 'decoy';
  q: 1 | 2 | 3;
  p: V3; v: V3; err: number;
  first: number; last: number;
  ident: Ident; cls: string;   // what we think it is
  teleDwell: number;
  bearingOnly: boolean;
  seenBy: number;      // number of observers this tick
  lag: number;         // light delay on the last observation, s
  kf: KF;              // Kalman filter state
  ell: [number, number, number]; // 1-sigma error ellipse: semi-major, semi-minor (m), angle (rad)
  flux?: number;       // v0.5: irradiance at the best observer on the last look, W/m^2 (0 = unknown, e.g. ESM)
  from?: V3;           // v0.5: that observer's position
  coast?: boolean;     // v0.5: not seen on the last look; position is the filter's prediction
  rho?: number;        // v0.5: best range accuracy geometry has given so far (sigma / range)
  anc?: { ship: number; t: number; tdp: V3; tdv: V3 }; // v0.5: parallax anchor (observer's thrust displacement)
}

export interface LogEntry { t: number; side: Side | 'all'; msg: string; kind: 'info' | 'warn' | 'kill' | 'roe' | 'event' }
export interface Score { B: number; R: number; detail: { t: number; side: 'B' | 'R'; pts: number; why: string }[] }

export interface World {
  version: string;
  scenario: 'lagrange' | 'escort' | 'taskforce';
  seed: number; t: number; dt: number; rng: [number, number, number, number];
  nextId: number;
  ships: Ship[]; missiles: Missile[]; slugs: Slug[]; decoys: Decoy[]; structs: Structure[];
  tracks: Record<'B' | 'R', Record<string, Track>>;
  log: LogEntry[];
  score: Score;
  coa: string;            // Red's hidden plan
  intel: string;          // what Blue's briefing says
  player: 'B' | 'R';
  over: boolean; result: string;
  events: { t: number; done: boolean; kind: string }[];
  control: { B: number; R: number }; // hours of depot control
  endT: number;
  orders: { t: number; side: 'B' | 'R'; ship: number; cmd: Command }[]; // replay log
  lastSensor: number;
  flags: Record<string, number>;
  sched: { t: number; side: 'B' | 'R'; ship: number; target: number; count: number; tot?: number }[]; // planned launches (time on target)
  stats: Record<string, number>; // counters for the after-action review and balance runs
}

/** Player command (also what the AI issues), logged for replays. */
export type Command =
  | { c: 'order'; ship: number; order: Order }
  | { c: 'roe'; ship: number; roe: Ship['roe'] }
  | { c: 'emcon'; ship: number; radiators?: boolean; lidar?: boolean; transponder?: boolean }
  | { c: 'salvo'; ship: number; target: number; count: number; tot?: number }
  | { c: 'fire'; ship: number; weapon: number; target: number | null }
  | { c: 'decoy'; ship: number }
  | { c: 'tele'; ship: number; track: number | null }
  | { c: 'mode'; ship: number; weapon: number; mode: WeaponMode }
  | { c: 'decoyAuto'; ship: number; on: boolean }
  | { c: 'posture'; ship: number; posture: Posture | 'auto' }
  | { c: 'rules'; ship: number; missile?: boolean; sink?: boolean; hit?: boolean }
  | { c: 'edgeOn'; ship: number; track: number | null }
  | { c: 'ping'; ship: number }
  | { c: 'assume'; ship: number; track: number; cls: string; dark?: boolean }
  | { c: 'strike'; ship: number; ships: number[]; target: number; perShip: number; tot: number };

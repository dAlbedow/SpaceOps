/**
 * Scenario: "Lagrange Watch" (cislunar, 48 hours). The Atlantic Federation holds the L1
 * propellant depot; a Meridian Commonwealth force has massed around the Moon. Red picks one of
 * three hidden plans; Blue's briefing is right about it 70% of the time.
 */
import { lpoint, N_MOON, railState, Rail, moonPos } from './bodies';
import { A_MOON, R_GEO } from './constants';
import { DESIGNS, Design, NAVIES, MISSILES, MissileType } from './components';
import { lambert } from './lambert';
import { Rng } from './rng';
import { makeShip, VERSION, command, step } from './sim';
import { setMoteSpawner } from './ai';
import { add, scale, sub, unit, V3 } from './vec';
import { Structure, World, Ship } from './world';
import { cos, sin, atan2 } from './dmath';
import { escortBriefing } from './escortRules';

export const COAS = {
  screen: { name: 'Mass-driver salvo screen', brief: 'Missile barges and destroyers advance openly from the Moon behind waves of mass-driver drones and decoys.' },
  shadow: { name: 'Shadow approach behind the Moon', brief: 'A strike group waits at L2, hidden by the Moon, then runs cold through a lunar flyby for a fast raid on the depot.' },
  mimic: { name: 'Mimic among freighters', brief: 'Warships spoof freighter transponders and join the Moon–depot traffic lane, dropping the disguise at close range.' },
} as const;
export type CoaId = keyof typeof COAS;

/** Co-rotating offset from a Lagrange point to an inertial state at t = 0. */
function atL(point: 'L1' | 'L2' | 'L4' | 'L5', off: V3): [V3, V3] {
  return railState({ kind: 'lpoint', point, offset: off }, 0);
}
/** Co-rotating offset from the Moon. */
function nearMoon(off: V3): [V3, V3] {
  const p: V3 = [A_MOON + off[0], off[1], 0];
  return [p, [-N_MOON * p[1], N_MOON * p[0], 0]];
}

function structure(w: World, side: 'B' | 'R' | 'N', name: string, kind: Structure['kind'], rail: Rail, noStrike: boolean, radius: number): Structure {
  const [p, v] = railState(rail, 0);
  const st: Structure = { id: w.nextId++, side, name, kind, rail, p, v, hp: 100, noStrike, radius };
  w.structs.push(st);
  return st;
}

/** v0.5: angles-only passive tracking is the default for new games; 'classic' keeps the v0.4 sensors. */
export const AO_DEFAULT = true;

export function newWorld(seed: number, player: 'B' | 'R' = 'B', coa?: CoaId, classic = !AO_DEFAULT): World {
  const rng = new Rng(seed);
  const pick = (['screen', 'shadow', 'mimic'] as CoaId[])[rng.int(3)];
  const plan = coa ?? pick;
  const honest = rng.chance(0.7);
  const others = (['screen', 'shadow', 'mimic'] as CoaId[]).filter((c) => c !== plan);
  const intel = honest ? plan : others[rng.int(2)];
  const w: World = {
    version: VERSION, scenario: 'lagrange', seed, t: 0, dt: 10, rng: [0, 0, 0, 0], nextId: 1,
    ships: [], missiles: [], slugs: [], decoys: [], structs: [],
    tracks: { B: {}, R: {} }, log: [], score: { B: 0, R: 0, detail: [] },
    coa: plan, intel, player, over: false, result: '', events: [], control: { B: 0, R: 0 },
    endT: 48 * 3600, orders: [], lastSensor: 0, flags: classic ? {} : { ao: 1 }, stats: {}, sched: [],
  };
  const depot = structure(w, 'B', 'Waypoint Depot (L1)', 'depot', { kind: 'lpoint', point: 'L1' }, false, 400);
  structure(w, 'N', 'Helios Array (GEO)', 'array', { kind: 'earthOrbit', r: R_GEO, phase: 0.35 }, true, 3000);
  structure(w, 'N', 'Concordia Habitat (L4)', 'habitat', { kind: 'lpoint', point: 'L4' }, true, 2000);
  const term = structure(w, 'R', 'Shackleton Terminal (mass driver)', 'terminal', { kind: 'moonSurface', angle: 0.6 }, false, 1500);

  // ---------------- Blue: depot garrison, pickets, and a reinforcement en route
  const B = (d: Design, name: string, st: [V3, V3], role: string, station?: V3, heading = Math.PI) => {
    const s = makeShip(w, d, 'B', name, st[0], st[1], role, heading);
    if (station) s.station = { kind: 'lpoint', point: 'L1', offset: station };
    return s;
  };
  B(DESIGNS.Constellation, 'Constellation', atL('L1', [-3e5, 0, 0]), 'defend', [-3e5, 0, 0], 0);
  B(DESIGNS.Halyard, 'Halyard', atL('L1', [2e5, 3e5, 0]), 'defend', [2e5, 3e5, 0], 0);
  B(DESIGNS.Halyard, 'Lanyard', atL('L1', [2e5, -3e5, 0]), 'defend', [2e5, -3e5, 0], 0);
  B(DESIGNS.Watchman, 'Picket North', atL('L1', [0, 4e7, 0]), 'picket', [0, 4e7, 0]);
  B(DESIGNS.Watchman, 'Picket South', atL('L1', [0, -4e7, 0]), 'picket', [0, -4e7, 0]);
  // reinforcement: left GEO a day ago, cruising toward L1 at 1.2 km/s
  const [l1p, l1v] = lpoint('L1', 0);
  for (const [i, [d, name]] of ([[DESIGNS.Constellation, 'Resolute'], [DESIGNS.Halyard, 'Bowline']] as [Design, string][]).entries()) {
    const p: V3 = [l1p[0] - 1.25e8, l1p[1] - 1.5e7 + i * 6e5, 0];
    const u: V3 = [(l1p[0] - p[0]), (l1p[1] - p[1]), 0];
    const n = Math.sqrt(u[0] * u[0] + u[1] * u[1]);
    const v: V3 = [l1v[0] + (u[0] / n) * 1200, l1v[1] + (u[1] / n) * 1200, 0];
    const s = B(d, name, [p, v], 'reinforce', [-4e5 - i * 2e5, -2e5, 0], Math.PI);
    s.goT = 0; s.arriveT = (34 + rng.range(-2, 2)) * 3600;
  }

  // ---------------- neutral traffic: freighters on the Moon-depot and GEO-depot lanes
  const lanes: [string, [V3, V3], number][] = [
    ['Freighter Aurora Bay', nearMoon([-2.3e7, 6e6, 0]), 22],
    ['Freighter Coromandel', nearMoon([-2.6e7, -5e6, 0]), 26],
    ['Freighter Pell', atL('L1', [-6e7, 1e7, 0]), 30],
    ['Freighter Hanse Star', nearMoon([-3.0e7, 2e6, 0]), 18],
  ];
  for (const [name, st, h] of lanes) {
    const s = makeShip(w, DESIGNS.Freighter, 'N', name, st[0], st[1], 'civil', Math.PI);
    s.transponder = name; s.dest = depot.id; s.arriveT = (h + rng.range(-1, 1)) * 3600;
  }

  // ---------------- Red: forces depend on the hidden plan
  const R = (d: Design, name: string, st: [V3, V3], role: string) => makeShip(w, d, 'R', name, st[0], st[1], role, Math.PI);
  const jitter = (s: [V3, V3], k: number): [V3, V3] => [add(s[0], [rng.range(-1, 1) * k, rng.range(-1, 1) * k, 0]), s[1]];
  if (plan === 'screen') {
    // the open plan trades surprise for mass: two more missile barges than the hidden plans
    const names = ['Ridgeback Huaiyang', 'Ridgeback Kaiping', 'Ridgeback Tengchong', 'Kestrel Baima', 'Kestrel Qingyun', 'Kestrel Wuyi', 'Kestrel Taibai', 'Kestrel Lingyan'];
    names.forEach((n, i) => {
      const s = R(i < 3 ? DESIGNS.Ridgeback : DESIGNS.Kestrel, n, jitter(nearMoon([-1.4e7, (i % 2 ? 1 : -1) * 1.8e7, 0]), 1.5e6), 'strike');
      s.goT = rng.range(0.5, 2.5) * 3600; s.arriveT = s.goT + (i < 3 ? 27 : 25) * 3600;
    });
    w.flags.mdLeft = 18; w.flags.mdNext = rng.range(14, 17) * 3600; w.flags.mdGap = 500; w.flags.mdTof = 9 * 3600;
  } else if (plan === 'shadow') {
    // in lunar orbit on the far side, hidden from L1 by the Moon
    const names = ['Ridgeback Huaiyang', 'Ridgeback Kaiping', 'Ridgeback Tengchong', 'Ridgeback Lushan', 'Kestrel Baima', 'Kestrel Qingyun'];
    const goT = rng.range(1, 3) * 3600;
    names.forEach((n, i) => {
      const r = 1.5e7 + i * 4e5;
      const ang = (i - 2.5) * 0.04; // selenocentric angle from the +x axis: 0 is the far side
      const vc = Math.sqrt(4.9048695e12 / r);
      const pos: V3 = [A_MOON + r * cos(ang), r * sin(ang), 0];
      const vel: V3 = [-N_MOON * pos[1] - vc * sin(ang), N_MOON * pos[0] + vc * cos(ang), 0];
      const s = R(i < 4 ? DESIGNS.Ridgeback : DESIGNS.Kestrel, n, [pos, vel], 'shadow');
      s.goT = goT + i * 300; s.arriveT = goT + 16 * 3600;
    });
    w.flags.mdLeft = 6; w.flags.mdNext = goT + 5 * 3600; w.flags.mdGap = 600; w.flags.mdTof = 9 * 3600;
  } else {
    const names = ['Ridgeback Huaiyang', 'Ridgeback Kaiping', 'Ridgeback Tengchong', 'Ridgeback Lushan', 'Kestrel Baima', 'Kestrel Qingyun'];
    names.forEach((n, i) => {
      const s = R(i < 4 ? DESIGNS.Ridgeback : DESIGNS.Kestrel, n, jitter(nearMoon([-2.2e7 - i * 1.5e6, (i % 3 - 1) * 5e6, 0]), 1e6), 'mimic');
      s.arriveT = (20 + i * 0.6 + rng.range(0, 1)) * 3600; s.mimicUntil = i < 4 ? 6e6 : 2.2e7;
      s.transponder = `Freighter ${n.split(' ')[1]}`; s.spoofing = true;
    });
    w.flags.mdLeft = 8; w.flags.mdNext = rng.range(12, 14) * 3600; w.flags.mdGap = 600; w.flags.mdTof = 9 * 3600;
  }
  // a false contact and a sensor fault (fog and friction)
  w.events.push({ t: rng.range(3, 12) * 3600, done: false, kind: 'fault' });
  w.events.push({ t: rng.range(2, 8) * 3600, done: false, kind: 'false' });
  w.flags.terminal = term.id;
  w.rng = rng.state();
  return w;
}

setMoteSpawner((w: World, p: V3, v: V3, k: number) => {
  const s: Ship = makeShip(w, DESIGNS.Mote, 'R', `Mote ${String(19 - k).padStart(2, '0')}`, [...p] as V3, v, 'swarm', 0);
  s.radiators = false;
  s.phase = 'swarm';
  w.log.push({ t: w.t, side: 'R', msg: `Mass driver launched ${s.name}`, kind: 'info' });
});

export function briefing(w: World, side: 'B' | 'R'): string {
  if (w.scenario === 'escort') return escortBriefing(w);
  if (w.scenario === 'taskforce') return taskForceBriefing(side);
  const c = COAS[w.intel as CoaId];
  if (side === 'B') {
    return `You command the ${NAVIES.B.name}. Hold the Waypoint propellant depot at Earth-Moon L1 for 48 hours. ` +
      `A Meridian force of perhaps four to eight warships has massed around the Moon, and the Shackleton mass driver is active. ` +
      `Intelligence assesses (moderate confidence) that they will attempt: ${c.name}. ${c.brief} ` +
      `Reinforcements (Resolute, Bowline) are cruising from GEO and should arrive around H+34. ` +
      `Strict identification rules: engaging anything not identified Hostile is an ROE violation; neutral freighters, the Helios Array and Concordia Habitat are no-strike.`;
  }
  const own = COAS[w.coa as CoaId];
  return `You command the ${NAVIES.R.name}. Your plan: ${own.name}. ${own.brief} ` +
    `Seize or disable the Waypoint depot at L1 within 48 hours without hitting the Helios Array, Concordia Habitat or neutral freighters. ` +
    `Atlantic reinforcements are expected from GEO around H+34: strike before they arrive.`;
}

/** Rebuild a battle from its seed and the player's logged orders (shareable replays). */
export function replay(seed: number, player: 'B' | 'R', coa: CoaId, orders: World['orders'], untilT: number, scenario: World['scenario'] = 'lagrange', classic = !AO_DEFAULT): World {
  const w = scenario === 'escort' ? newEscort(seed, classic) : scenario === 'taskforce' ? newTaskForce(seed, player, classic) : newWorld(seed, player, coa, classic);
  let i = 0;
  const apply = () => { while (i < orders.length && orders[i].t <= w.t) { const o = orders[i++]; command(w, o.side, o.cmd, true); } };
  apply();
  while (!w.over && w.t < untilT) { step(w); apply(); }
  return w;
}

// ------------------------------------------------------------ tutorial: First Watch (escort)
/**
 * Tutorial scenario "First Watch": the frigate Halyard escorts the freighter Marigold into the
 * L1 depot. A cutter running dark wants to board her; the lunar mass driver may join in.
 * About ten hours; teaches sensors, identification, turns, the engagement planner and fire control.
 */
export function newEscort(seed: number, classic = !AO_DEFAULT): World {
  const rng = new Rng(seed ^ 0x5eed);
  const w: World = {
    version: VERSION, scenario: 'escort', seed, t: 0, dt: 10, rng: [0, 0, 0, 0], nextId: 1,
    ships: [], missiles: [], slugs: [], decoys: [], structs: [],
    tracks: { B: {}, R: {} }, log: [], score: { B: 0, R: 0, detail: [] },
    coa: 'escort', intel: 'escort', player: 'B', over: false, result: '', events: [], control: { B: 0, R: 0 },
    endT: 11 * 3600, orders: [], lastSensor: 0, flags: classic ? {} : { ao: 1 }, stats: {}, sched: [],
  };
  const depot = structure(w, 'B', 'Waypoint Depot (L1)', 'depot', { kind: 'lpoint', point: 'L1' }, false, 400);
  structure(w, 'N', 'Helios Array (GEO)', 'array', { kind: 'earthOrbit', r: R_GEO, phase: 0.35 }, true, 3000);
  structure(w, 'N', 'Concordia Habitat (L4)', 'habitat', { kind: 'lpoint', point: 'L4' }, true, 2000);
  const term = structure(w, 'R', 'Shackleton Terminal (mass driver)', 'terminal', { kind: 'moonSurface', angle: 0.6 }, false, 1500);
  // Marigold: inbound from the Earth side, cruising at 1.4 km/s toward the depot
  const off: V3 = [-3.0e7, 7e6, 0];
  const [fp, fv] = atL('L1', off);
  const dirRot: V3 = [-off[0], -off[1], 0];
  const n = Math.sqrt(dirRot[0] * dirRot[0] + dirRot[1] * dirRot[1]);
  const u: V3 = [dirRot[0] / n, dirRot[1] / n, 0]; // at t = 0 the rotating and inertial axes coincide
  const fr = makeShip(w, DESIGNS.Tanker, 'N', 'Marigold', fp, [fv[0] + u[0] * 1100, fv[1] + u[1] * 1100, 0], 'convoy', atan2(u[1], u[0]));
  fr.transponder = 'Tanker Marigold'; fr.dest = depot.id; fr.arriveT = 8 * 3600;
  // Halyard, 600 km ahead of her on the same course
  const hp: V3 = [fp[0] + u[0] * 5e5 - u[1] * 3e5, fp[1] + u[1] * 5e5 + u[0] * 3e5, 0];
  const h = makeShip(w, DESIGNS.Halyard, 'B', 'Halyard', hp, [...fr.v] as V3, 'escort', atan2(u[1], u[0]));
  h.station = { kind: 'ent', id: fr.id, offset: [u[0] * 5e5, u[1] * 5e5, 0] };
  // v0.5: Halyard starts QUIET under the player's control, so the tutorial can teach ranging (ping)
  if (!classic) { h.posture = 'quiet'; h.postureBy = 'player'; }
  // the cutter: dark, coasting, 11,000 km off the lane on the Moon side
  const cp: V3 = [fp[0] + u[0] * 0.7e7 + u[1] * 0.9e7, fp[1] + u[1] * 0.7e7 - u[0] * 0.9e7, 0];
  const cv0: V3 = [-N_MOON * cp[1], N_MOON * cp[0], 0]; // co-rotating, like everything else on the lane
  const c = makeShip(w, DESIGNS.Cutter, 'R', 'Cutter Jinghai', cp, cv0, 'cutter', 0);
  c.transponder = ''; c.goT = rng.range(0.5, 0.8) * 3600; c.arriveT = c.goT + rng.range(3.0, 3.6) * 3600;
  c.dest = fr.id;
  // the mass driver sends two Motes after Marigold later on
  w.flags.mdLeft = 2; w.flags.mdNext = rng.range(1.5, 1.9) * 3600; w.flags.mdGap = 400; w.flags.mdTof = 3.0 * 3600; w.flags.mdTarget = fr.id;
  w.flags.terminal = term.id; w.flags.marigold = fr.id; w.flags.escortShip = h.id; w.flags.cutter = c.id;
  w.rng = rng.state();
  return w;
}

// ------------------------------------------------------------ task-force battle: Trojan Gate
/**
 * "Trojan Gate": two task forces converge on the Trojan Relay at Earth-Moon L4, a neutral
 * communications and propellant node both sides want. No hidden plan: the contest is the meeting
 * engagement itself. Atlantic: 3 Constellation, 4 Halyard, 2 Watchman pickets, mixed missiles
 * (Glaive two-stage, Pike imaging, Wisp decoys). Meridian: 3-4 Ridgeback, 2-3 Kestrel, 6 Mote drones,
 * Sparrow and Harrier missiles. Control of the relay scores by the hour; kills score by cost.
 */
export const TF_HOURS = 36;
const withMissiles = (d: Design, cls: string, swap: Partial<Record<string, MissileType>>, cells?: number): Design => ({
  ...d, cls,
  weapons: d.weapons.map((x) => x.kind === 'missiles' ? { ...x, missile: swap[x.missile] ?? x.missile, cells: cells ?? x.cells, name: `${MISSILES[swap[x.missile] ?? x.missile].name.split(' ')[0]} cells` } : x),
});

export function newTaskForce(seed: number, player: 'B' | 'R' = 'B', classic = !AO_DEFAULT): World {
  const rng = new Rng(seed ^ 0x7a5c);
  const w: World = {
    version: VERSION, scenario: 'taskforce', seed, t: 0, dt: 10, rng: [0, 0, 0, 0], nextId: 1,
    ships: [], missiles: [], slugs: [], decoys: [], structs: [],
    tracks: { B: {}, R: {} }, log: [], score: { B: 0, R: 0, detail: [] },
    coa: 'taskforce', intel: 'taskforce', player, over: false, result: '', events: [], control: { B: 0, R: 0 },
    endT: TF_HOURS * 3600, orders: [], lastSensor: 0, flags: classic ? {} : { ao: 1 }, stats: {}, sched: [],
  };
  const relay = structure(w, 'N', 'Trojan Relay (L4)', 'depot', { kind: 'lpoint', point: 'L4' }, true, 300);
  w.flags.relay = relay.id;
  const [l4p, l4v] = lpoint('L4', 0);
  // from L4 the Earth and the Moon are only 60 degrees apart: Monsoon comes from the Moon side,
  // Halberd from directly opposite (it swung out from a high Earth orbit)
  const toMoon = unit(sub(moonPos(0), l4p)), toEarth = scale(toMoon, -1);
  const perp = (u: V3): V3 => [-u[1], u[0], 0];
  // both forces start about 35,000 km out, closing on L4 at 600 m/s; the autopilots brake for the arrival
  const start = (dir: V3, along: number, across: number): [V3, V3] => {
    const p = add(l4p, add(scale(dir, along), scale(perp(dir), across)));
    return [p, add(l4v, scale(dir, -600))];
  };
  const go = (s: Ship, dir: V3, standoff: number, across: number, hours: number) => {
    s.station = { kind: 'ent', id: relay.id, offset: add(scale(dir, standoff), scale(perp(dir), across)) };
    s.goT = 0; s.arriveT = (hours + rng.range(-1.5, 1.5)) * 3600;
  };
  // ---- Atlantic Task Force Halberd (from the far side of L4)
  const consG = withMissiles(DESIGNS.Constellation, 'Constellation', { lance: 'glaive' }, 8);
  const consW = withMissiles(DESIGNS.Constellation, 'Constellation', { lance: 'lance' }, 8);
  const halP = withMissiles(DESIGNS.Halyard, 'Halyard', { lance: 'pike' });
  const halW = withMissiles(DESIGNS.Halyard, 'Halyard', { lance: 'wisp' }, 10);
  const blue: [Design, string, number][] = [[consG, 'Resolute', 0], [consW, 'Constellation', 1], [consW, 'Sentinel', 2], [halP, 'Halyard', 3], [halP, 'Lanyard', 4], [DESIGNS.Halyard, 'Bowline', 5], [halW, 'Ratline', 6]];
  for (const [d, name, i] of blue) {
    const across = (i - 3) * 6e5;
    const s = makeShip(w, d, 'B', name, start(toEarth, 3.5e7 + (i % 2) * 1e6, across)[0], start(toEarth, 3.5e7, across)[1], 'converge', Math.PI);
    go(s, toEarth, 2.5e6 + (i % 3) * 5e5, across, 13);
  }
  for (const [k, name] of [[-1, 'Picket Port'], [1, 'Picket Starboard']] as [number, string][]) {
    const s = makeShip(w, DESIGNS.Watchman, 'B', name, ...start(toEarth, 3e7, k * 1.5e7), 'converge', Math.PI);
    go(s, toEarth, 8e6, k * 1.5e7, 10);
  }
  // ---- Meridian Task Force Monsoon (from the Moon side)
  const ridH = withMissiles(DESIGNS.Ridgeback, 'Ridgeback', { sparrow: 'harrier' });
  const red: [Design, string, number][] = [[DESIGNS.Ridgeback, 'Ridgeback Huaiyang', 0], [ridH, 'Ridgeback Kaiping', 1], [DESIGNS.Ridgeback, 'Ridgeback Tengchong', 2],
    [DESIGNS.Kestrel, 'Kestrel Baima', 3], [DESIGNS.Kestrel, 'Kestrel Qingyun', 4]];
  // the order of battle varies: a third barge, or a fourth destroyer
  if (rng.chance(0.5)) red.push([DESIGNS.Kestrel, 'Kestrel Wuyi', 5]); else red.push([DESIGNS.Ridgeback, 'Ridgeback Lushan', 5]);
  for (const [d, name, i] of red) {
    const across = (i - 3) * 6e5;
    const s = makeShip(w, d, 'R', name, start(toMoon, 3.5e7 + (i % 2) * 1e6, across)[0], start(toMoon, 3.5e7, across)[1], 'converge', 0);
    go(s, toMoon, (d.cls === 'Kestrel' ? 6e6 : 2.5e6) + (i % 2) * 5e5, across, d.cls === 'Kestrel' ? 14 : 12.5);
  }
  for (let k = 0; k < 6; k++) {
    const across = (k - 2.5) * 1.5e6;
    const s = makeShip(w, DESIGNS.Mote, 'R', `Mote ${String(k + 1).padStart(2, '0')}`, ...start(toMoon, 3.2e7, across), 'converge', 0);
    s.radiators = false;
    go(s, toMoon, -2e6, across, 11); // the drone screen pushes past the relay toward the Atlantic side
  }
  // ---- neutral traffic through the relay
  for (const [name, off, h] of [['Freighter Kerguelen', 5e7, 9], ['Freighter Tasman', -4e7, 16]] as [string, number, number][]) {
    const s = makeShip(w, DESIGNS.Freighter, 'N', name, ...start(perp(toEarth), off, 0), 'civil', 0);
    s.transponder = name; s.dest = relay.id; s.arriveT = (h + rng.range(-1, 1)) * 3600;
  }
  w.events.push({ t: rng.range(3, 10) * 3600, done: false, kind: 'fault' });
  w.rng = rng.state();
  return w;
}

function taskForceBriefing(side: 'B' | 'R'): string {
  const common = `Both task forces are converging on the Trojan Relay at Earth-Moon L4, a neutral node (no-strike), : missile exchanges begin around H+12 and the forces reach laser range around H+24. ` +
    `Control of the relay (armed ships within 5,000 km and the other side's none) scores every hour; kills score by the value of what is destroyed. ${TF_HOURS} hours. ` +
    `Strict identification rules and neutral freighters on the relay lanes.`;
  return side === 'B'
    ? `You command Atlantic Task Force Halberd: Resolute, Constellation and Sentinel (laser cruisers; Resolute carries Glaive two-stage missiles), Halyard and Lanyard (Pike imaging-seeker missiles), Bowline (Lances), Ratline (Wisp decoy missiles to draw fire), and two Watchman pickets out on the flanks. Meridian Task Force Monsoon (three or four Ridgebacks, two or three Kestrel missile barges, a screen of Mote drones) comes from the Moon side. ${common}`
    : `You command Meridian Task Force Monsoon: three Ridgeback laser destroyers (Kaiping carries Harrier semi-active missiles: keep a lidar on the target), two Kestrel missile barges, a third barge or a fourth destroyer, and six Mote drones as a forward screen. Atlantic Task Force Halberd (three Constellations, four Halyards, two pickets; Glaive, Pike and Wisp missiles reported) comes from the far side of L4. ${common}`;
}

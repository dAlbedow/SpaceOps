/** Simulation step, commands, scoring, save/load and replay. */
import { BODIES, bodyPos, railState } from './bodies';
import { derive, Design, NAVIES, NEUTRAL_TECH, ZONES, ARMOUR, Zone, Side } from './components';
import { armed, mobile } from './damage';
import { radiatorFlux } from './physics';
import { cos, sin } from './dmath';
import { Rng } from './rng';
import { sensorsTick, SENSOR_DT, shipSignature } from './sensors';
import { Hooks, launchMissile, missilesTick, slugsTick, weaponsTick, inboundMissiles } from './combat';
import { actuate, orderControl, Control, avoidBodies } from './pilot';
import { add, dist, norm, scale, V3 } from './vec';
import { Command, Ship, Structure, SubName, World, Order, WeaponState } from './world';
import { MISSILES } from './components';
import { doctrine } from './ai';
import { gravity } from './bodies';
import { eventsTick } from './events';
import { escortObjectives } from './escortRules';
import { emconDefaults, emconTick, setPosture, DEFAULT_RULES } from './emcon';
import { assumeClass } from './solution';

export const VERSION = '0.6.0';
export const DEPOT_RADIUS = 5e6; // m: armed presence within this range controls the depot

export function makeShip(w: World, design: Design, side: Side, name: string, p: V3, v: V3, role: string, heading = 0): Ship {
  const tech = side === 'N' ? NEUTRAL_TECH : NAVIES[side].tech;
  const der = derive(design, tech);
  const armour = {} as Record<Zone, number[]>;
  const karmour = {} as Record<Zone, number[]>;
  for (const z of ZONES) {
    armour[z] = design.armour[z].map((L) => L.t * ARMOUR[L.kind].rho * ARMOUR[L.kind].laser);
    karmour[z] = design.armour[z].map((L) => L.t);
  }
  const sub = { drive: 1, kick: 1, reactor: 1, radiators: 1, sensors: 1, tanks: 1, crew: 1, magazine: 1, weapons: 1 } as Record<SubName, number>;
  const s: Ship = {
    id: w.nextId++, side, name, cls: design.cls, crewed: design.crewed, design, der,
    p, v, heading, alive: true, killed: false,
    mass: der.wetKg, fusionProp: design.fusion ? design.fusion.propKg : 0, kickProp: design.kick.propKg,
    heat: 0, radiators: true, lidar: false, transponder: design.transponder ? `${design.transponder}` : '', spoofing: false,
    armour, karmour, sub, structure: 10 + der.dryKg / 2e4, structureMax: 10 + der.dryKg / 2e4, radArea: design.radiatorM2,
    weapons: design.weapons.map((d) => ({ def: d, mode: (d.kind === 'flak' || (d.kind === 'laser' && d.role === 'pd') ? 'pd-self' : 'auto') as WeaponState['mode'], cool: 0, target: null, ammo: d.kind === 'missiles' ? d.cells : d.kind === 'laser' ? 0 : d.ammo, dwell: 0, hp: 1 })),
    decoys: design.decoys, order: { type: 'doctrine' }, auto: { type: 'coast' }, phase: '', nextSalvo: 0, nextDecoy: 0, autoDecoy: true, roe: 'tight', role, thrusting: '', accel: [0, 0, 0], tele: null, lastFire: 0, crewLoss: 0,
    posture: 'quiet', postureBy: 'auto', rules: { ...DEFAULT_RULES }, broken: {}, edgeOn: null, lastStructure: 0,
  };
  s.lastStructure = s.structure;
  if (design.transponder && side !== 'N') s.transponder = `${design.transponder.split(' ')[0]} ${name}`;
  w.ships.push(s);
  return s;
}

export function hooks(w: World): Hooks {
  return {
    log: (side, msg, kind = 'info') => { w.log.push({ t: w.t, side: side as 'B' | 'R' | 'all', msg, kind }); if (w.log.length > 600) w.log.splice(0, w.log.length - 600); },
    score: (side, pts, why) => addScore(w, side, pts, why),
    hitNeutral: (by, what) => {
      const key = `nh_${by}_${what}`;
      if ((w.flags[key] ?? -1e9) > w.t - 600) return; // one incident per munition burst
      w.flags[key] = w.t;
      addScore(w, by, -500, `Hit a neutral (${what})`);
      w.log.push({ t: w.t, side: 'all', msg: `Neutral ${what} hit by ${NAVIES[by].short} fire`, kind: 'roe' });
    },
    killed: (s, by) => {
      const pol = s.side === 'B' && s.crewed ? 1.5 : 1; // Atlantic Federation: low tolerance for crew losses
      if (s.side === 'N') addScore(w, by, -1500, `Destroyed a neutral (${s.name})`);
      else addScore(w, by, Math.round(s.der.cost * pol), `Destroyed ${s.name} (${s.cls})`);
      w.log.push({ t: w.t, side: 'all', msg: `${s.name} (${s.cls}) destroyed`, kind: 'kill' });
    },
    structHit: (st, by, pts) => structHit(w, st, by, pts),
  };
}

function structHit(w: World, st: Structure, by: 'B' | 'R', pts: number): void {
  st.hp = Math.max(0, st.hp - pts);
  if (st.noStrike) {
    addScore(w, by, -800, `Hit no-strike ${st.name}`);
    w.log.push({ t: w.t, side: 'all', msg: `No-strike asset ${st.name} hit by ${NAVIES[by].short} fire`, kind: 'roe' });
  } else w.log.push({ t: w.t, side: 'all', msg: `${st.name} hit (${st.hp.toFixed(0)}% structure)`, kind: 'event' });
}

export function addScore(w: World, side: 'B' | 'R', pts: number, why: string): void {
  w.score[side] += pts;
  w.score.detail.push({ t: w.t, side, pts, why });
}

/** Choose the step: long when nothing is close, short when weapons are in play. */
function chooseDt(w: World): number {
  let close = false;
  for (const m of w.missiles) {
    if (m.seeker != null) {
      const t = w.ships.find((s) => s.id === m.seeker) ?? w.decoys.find((d) => d.id === m.seeker);
      if (t && dist(t.p, m.p) < 2e5) return 0.25; // end-game: fuzing and point defence
    }
    if (!close) for (const s of w.ships) if (s.alive && s.side !== m.side && dist(s.p, m.p) < 5e6) { close = true; break; }
  }
  if (close || w.slugs.length) return 1;
  if (w.missiles.length) return 4;
  for (const a of w.ships) {
    if (!a.alive || a.side === 'N') continue;
    for (const b of w.ships) if (b.alive && b.side !== a.side && b.side !== 'N' && dist(a.p, b.p) < 1e7) return 2;
  }
  return 10;
}

export function step(w: World, maxDt = Infinity): number {
  if (w.over) return 0;
  const rng = new Rng(w.rng);
  const H = hooks(w);
  const dt = Math.min(chooseDt(w), maxDt);
  w.dt = dt;
  // rails
  for (const st of w.structs) { const [p, v] = railState(st.rail, w.t); st.p = p; st.v = v; }
  // AI and doctrine autopilots every 10 s of game time (and on the first step)
  if (Math.floor(w.t / 10) !== Math.floor((w.t - dt) / 10) || w.t === 0) { eventsTick(w, rng); doctrine(w, rng); }
  // control and integration (semi-implicit Euler)
  for (const s of w.ships) {
    if (!s.alive) continue;
    const c: Control = avoidBodies(w, s, orderControl(w, s, rng, dt));
    if (!c.face) c.face = faceDir(w, s);
    actuate(s, c, dt);
    const g = gravity(s.p, w.t);
    if (w.flags.ao) { s.tdv = add(s.tdv ?? [0, 0, 0], scale(s.accel, dt)); s.tdp = add(s.tdp ?? [0, 0, 0], scale(s.tdv, dt)); }
    s.v = add(s.v, scale(add(g, s.accel), dt));
    s.p = add(s.p, scale(s.v, dt));
    emconTick(w, s, H.log);
    heatTick(s, dt);
    if (s.lastFire && w.t - s.lastFire > 30) s.lastFire = 0;
  }
  for (const d of w.decoys) {
    if (!d.alive) continue;
    d.v = add(d.v, scale(gravity(d.p, w.t), dt));
    d.p = add(d.p, scale(d.v, dt));
    if (w.t > d.die) d.alive = false;
  }
  w.decoys = w.decoys.filter((d) => d.alive);
  // collisions with Earth and Moon
  for (const s of w.ships) {
    if (!s.alive) continue;
    for (const B of BODIES) if (dist(s.p, bodyPos(B, w.t)) < B.r) {
      s.alive = false; s.killed = true;
      w.log.push({ t: w.t, side: 'all', msg: `${s.name} impacted the ${B.name}`, kind: 'kill' });
      if (s.side !== 'N') addScore(w, s.side === 'B' ? 'R' : 'B', Math.round(s.der.cost * 0.5), `${s.name} lost to terrain`);
    }
  }
  w.t += dt;
  // scheduled launches (time-on-target strikes), both sides
  if (w.sched.some((x) => x.t <= w.t)) {
    const due = w.sched.filter((x) => x.t <= w.t);
    w.sched = w.sched.filter((x) => x.t > w.t);
    for (const k of due) command(w, k.side, { c: 'salvo', ship: k.ship, target: k.target, count: k.count, tot: k.tot }, false);
  }
  // sensors on a fixed cadence
  if (Math.floor(w.t / SENSOR_DT) !== Math.floor((w.t - dt) / SENSOR_DT)) { sensorsTick(w, rng); cueTelescopes(w); }
  // weapons
  for (const s of w.ships) weaponsTick(w, rng, s, dt, H);
  missilesTick(w, rng, dt, H, shipSignature);
  slugsTick(w, rng, dt, H);
  for (const s of w.ships) if (s.alive && s.structure <= 0) { s.alive = false; s.killed = true; H.killed(s, s.side === 'B' ? 'R' : 'B'); }
  // objectives and end
  objectives(w);
  w.rng = rng.state();
  return dt;
}

function faceDir(w: World, s: Ship): V3 | undefined {
  if (s.side === 'N') return undefined;
  // the player's edge-on hold: bow (and radiator edges) toward one track
  if (s.edgeOn != null) {
    const tr = w.tracks[s.side as 'B' | 'R'][String(s.edgeOn)];
    if (tr) return [tr.p[0] - s.p[0], tr.p[1] - s.p[1], 0];
    s.edgeOn = null;
  }
  // point the armoured bow at the most urgent threat; coilgun ships point at their target
  const th = inboundMissiles(w, s)[0];
  if (th) return [th.tr.p[0] - s.p[0], th.tr.p[1] - s.p[1], 0];
  const T = w.tracks[s.side as 'B' | 'R'];
  let best: V3 | undefined, bestR = 5e7;
  for (const k in T) {
    const tr = T[k];
    if (tr.kind !== 'ship' || (tr.ident !== 'H' && tr.ident !== 'S')) continue;
    const r = dist(tr.p, s.p);
    if (r < bestR) { bestR = r; best = [tr.p[0] - s.p[0], tr.p[1] - s.p[1], 0]; }
  }
  return best;
}

function heatTick(s: Ship, dt: number): void {
  const idle = s.design.reactorWe * 0.15 * (s.sub.reactor > 0.3 ? 1 : 0) + (s.crewed ? 2e6 : 2e5);
  s.heat += idle * dt;
  const out = s.radiators ? s.radArea * 2 * radiatorFlux(s.design.radiatorT) : 0;
  s.heat = Math.max(0, s.heat - out * dt);
  if (s.heat > s.design.sinkJ) {
    // overheating: forced radiator deployment, crew and electronics suffer
    s.radiators = true;
    s.sub.sensors = Math.max(0, s.sub.sensors - 0.002 * dt);
    if (s.crewed) s.sub.crew = Math.max(0, s.sub.crew - 0.001 * dt);
  }
}

function cueTelescopes(w: World): void {
  for (const s of w.ships) {
    if (!s.alive || s.side === 'N') continue;
    const T = w.tracks[s.side as 'B' | 'R'];
    if (s.tele != null && T[String(s.tele)] && (s.order.type !== 'doctrine' || T[String(s.tele)].ident !== 'D')) {
      const tr = T[String(s.tele)];
      if (tr.ident === 'H' && tr.cls !== '?' && tr.cls !== 'Warship' && !tr.cls.endsWith('?')) { /* keep */ }
      continue;
    }
    // cue on the nearest contact that is not yet classified
    let best: number | null = null, bestR = Infinity;
    for (const k in T) {
      const tr = T[k];
      if (tr.kind === 'missile' || tr.ident === 'D') continue;
      const done = tr.teleDwell >= 240;
      const r = dist(tr.p, s.p) * (done ? 10 : 1);
      if (r < bestR) { bestR = r; best = tr.id; }
    }
    s.tele = best;
  }
}

function objectives(w: World): void {
  if (w.scenario === 'escort') {
    escortObjectives(w, (side, pts, why) => addScore(w, side, pts, why), (msg) => {
      if (w.over) return;
      const fr = w.ships.find((s) => s.id === w.flags.marigold)!;
      const won = fr.alive && fr.side === 'N' && msg.includes('docked');
      w.over = true;
      w.result = `${won ? 'Tutorial complete' : 'Tutorial failed'} (${w.score.B} : ${w.score.R}). ${msg}`;
      w.log.push({ t: w.t, side: 'all', msg: `Scenario over: ${w.result}`, kind: 'event' });
    });
    return;
  }
  if (w.scenario === 'taskforce') { taskForceObjectives(w); return; }
  const depot = w.structs.find((x) => x.kind === 'depot')!;
  const hour = Math.floor(w.t / 3600);
  if (hour !== Math.floor((w.t - w.dt) / 3600)) {
    const b = w.ships.some((s) => s.side === 'B' && armed(s) && dist(s.p, depot.p) < DEPOT_RADIUS);
    const r = w.ships.some((s) => s.side === 'R' && armed(s) && dist(s.p, depot.p) < DEPOT_RADIUS);
    if (b && !r) { w.control.B++; addScore(w, 'B', 10, 'Depot held for an hour'); }
    if (r && !b) { w.control.R++; addScore(w, 'R', 15, 'Depot controlled for an hour'); }
  }
  const bAlive = w.ships.some((s) => s.side === 'B' && armed(s));
  const rAlive = w.ships.some((s) => s.side === 'R' && (armed(s) || s.order.type !== 'doctrine' && mobile(s)));
  const rStrike = w.ships.some((s) => s.side === 'R' && armed(s) && s.cls !== 'Mote');
  if (w.t >= w.endT || !bAlive || (!rStrike && !w.missiles.some((m) => m.side === 'R')) || depot.hp <= 25) finish(w, bAlive, rAlive || rStrike);
}

/** Trojan Gate: hourly control of the relay, kills by value; ends at the time limit or when one side cannot fight. */
function taskForceObjectives(w: World): void {
  const relay = w.structs.find((x) => x.kind === 'depot')!;
  const hour = Math.floor(w.t / 3600);
  const near = (side: 'B' | 'R') => w.ships.some((s) => s.side === side && armed(s) && s.cls !== 'Mote' && dist(s.p, relay.p) < DEPOT_RADIUS);
  if (hour !== Math.floor((w.t - w.dt) / 3600)) {
    const b = near('B'), r = near('R');
    if (b && !r) { w.control.B++; addScore(w, 'B', 15, 'Relay controlled for an hour'); }
    if (r && !b) { w.control.R++; addScore(w, 'R', 15, 'Relay controlled for an hour'); }
  }
  const bAlive = w.ships.some((s) => s.side === 'B' && armed(s) && s.cls !== 'Watchman');
  const rAlive = w.ships.some((s) => s.side === 'R' && armed(s) && s.cls !== 'Mote');
  if (w.over || !(w.t >= w.endT || !bAlive || !rAlive)) return;
  const b = near('B'), r = near('R');
  let why = b && !r ? 'Task Force Halberd holds the Trojan Relay.' : r && !b ? 'Task Force Monsoon holds the Trojan Relay.' : b && r ? 'The relay is contested.' : 'Neither side holds the relay.';
  if (b && !r) addScore(w, 'B', 200, 'Relay held at the end');
  if (r && !b) addScore(w, 'R', 200, 'Relay held at the end');
  if (!bAlive) why += ' Task Force Halberd can no longer fight.';
  if (!rAlive) why += ' Task Force Monsoon can no longer fight.';
  const d = w.score.B - w.score.R;
  const winner = d > 150 ? 'Atlantic Federation victory' : d < -150 ? 'Meridian Commonwealth victory' : 'Draw';
  w.over = true;
  w.result = `${winner} (${w.score.B} : ${w.score.R}). ${why}`;
  w.log.push({ t: w.t, side: 'all', msg: `Scenario over: ${w.result}`, kind: 'event' });
}

export function finish(w: World, bAlive: boolean, rAlive: boolean): void {
  if (w.over) return;
  const depot = w.structs.find((x) => x.kind === 'depot')!;
  const b = w.ships.some((s) => s.side === 'B' && armed(s) && dist(s.p, depot.p) < DEPOT_RADIUS);
  const r = w.ships.some((s) => s.side === 'R' && armed(s) && dist(s.p, depot.p) < DEPOT_RADIUS);
  let why = '';
  if (depot.hp <= 25) { addScore(w, 'R', 300, 'Depot disabled'); why = 'The depot has been disabled.'; }
  else if (r && !b) { addScore(w, 'R', 300, 'Depot seized'); why = 'Meridian forces control the depot.'; }
  else if (b && !r) { addScore(w, 'B', 300, 'Depot held'); why = 'The Atlantic Federation holds the depot.'; }
  else why = b && r ? 'The depot is contested.' : 'Neither side holds the depot.';
  if (!bAlive) why += ' The Atlantic squadron can no longer fight.';
  if (!rAlive) why += ' The Meridian strike force is spent.';
  const d = w.score.B - w.score.R;
  const winner = d > 150 ? 'Atlantic Federation victory' : d < -150 ? 'Meridian Commonwealth victory' : 'Draw';
  w.over = true;
  w.result = `${winner} (${w.score.B} : ${w.score.R}). ${why}`;
  w.log.push({ t: w.t, side: 'all', msg: `Scenario over: ${w.result}`, kind: 'event' });
}

// ------------------------------------------------------------ commands
export function command(w: World, side: 'B' | 'R', cmd: Command, logIt = true): string {
  const s = w.ships.find((x) => x.id === cmd.ship && x.alive);
  if (!s || s.side !== side) return 'No such ship';
  if (logIt) w.orders.push({ t: w.t, side, ship: cmd.ship, cmd: JSON.parse(JSON.stringify(cmd)) });
  const H = hooks(w);
  switch (cmd.c) {
    case 'order': s.order = JSON.parse(JSON.stringify(cmd.order)) as Order; return 'ok';
    case 'roe': s.roe = cmd.roe; return 'ok';
    case 'posture':
      if (cmd.posture === 'auto') { s.postureBy = 'auto'; s.broken = {}; return 'ok'; }
      setPosture(s, cmd.posture, 'player'); return 'ok';
    case 'rules':
      if (cmd.missile !== undefined) s.rules.missile = cmd.missile;
      if (cmd.sink !== undefined) s.rules.sink = cmd.sink;
      if (cmd.hit !== undefined) s.rules.hit = cmd.hit;
      return 'ok';
    case 'edgeOn': s.edgeOn = cmd.track; return 'ok';
    case 'ping':
      if (s.design.lidarW <= 0) return 'No lidar';
      if ((s.pingUntil ?? 0) <= w.t) s.pingPrev = s.lidar;
      s.pingUntil = w.t + 2 * SENSOR_DT;
      w.log.push({ t: w.t, side, msg: `${s.name} pings with lidar (heard by ESM)`, kind: 'info' });
      return 'ok';
    case 'assume': {
      const tr = w.tracks[side][String(cmd.track)];
      if (!tr) return 'No such track';
      const r = assumeClass(w, side, tr, cmd.cls, !!cmd.dark);
      if (r === 'ok') w.log.push({ t: w.t, side, msg: `T${cmd.track} ranged from brightness, assuming a ${cmd.dark ? 'dark ' : ''}${cmd.cls}`, kind: 'info' });
      return r;
    }
    case 'emcon':
      if (cmd.radiators !== undefined || cmd.lidar !== undefined) { setPosture(s, 'custom', 'player'); }
      if (cmd.radiators !== undefined) s.radiators = cmd.radiators;
      if (cmd.lidar !== undefined) s.lidar = cmd.lidar;
      if (cmd.transponder !== undefined) s.transponder = cmd.transponder ? (s.spoofing ? s.transponder || 'Freighter' : `${s.design.transponder.split(' ')[0]} ${s.name}`) : '';
      return 'ok';
    case 'salvo': {
      let n = 0;
      for (let i = 0; i < cmd.count; i++) if (launchMissile(w, s, cmd.target, H, cmd.tot)) n++;
      if (n) w.log.push({ t: w.t, side, msg: `${s.name} launched ${n} missile${n > 1 ? 's' : ''} at track ${cmd.target}`, kind: 'info' });
      return n ? 'ok' : 'No missiles launched (no ammunition, no track, or blocked line)';
    }
    case 'fire': { const ws = s.weapons[cmd.weapon]; if (!ws) return 'No such weapon'; ws.assigned = cmd.target; ws.mode = cmd.target != null ? 'manual' : (ws.def.kind === 'flak' || (ws.def.kind === 'laser' && ws.def.role === 'pd') ? 'pd-self' : 'auto'); return 'ok'; }
    case 'decoy': {
      if (s.decoys <= 0) return 'No decoys left';
      s.decoys--;
      const a = (w.nextId * 2.399) % 6.283;
      w.decoys.push({ id: w.nextId++, side: s.side as 'B' | 'R', parent: s.id, mimics: s.cls, p: [...s.p] as V3, v: add(s.v, [cos(a) * 40, sin(a) * 40, 0]), die: w.t + 3 * 3600, sig: s.der.sigWarm, alive: true });
      return 'ok';
    }
    case 'tele': s.tele = cmd.track; return 'ok';
    case 'mode': { const ws = s.weapons[cmd.weapon]; if (!ws) return 'No such weapon'; ws.mode = cmd.mode; if (cmd.mode === 'hold') ws.target = null; return 'ok'; }
    case 'decoyAuto': s.autoDecoy = cmd.on; return 'ok';
    case 'strike': return planStrike(w, side, cmd.ships, cmd.target, cmd.perShip, cmd.tot);
  }
}

/**
 * Time-on-target strike: every listed ship launches so that its missiles arrive at `tot`.
 * Launch times come from the same flight-time estimate the AI uses; missiles then pace
 * themselves. Returns 'ok' or why it cannot be done.
 */
export function strikeEstimate(w: World, s: Ship, target: { p: V3; v: V3 }): { tof: number; ok: boolean } {
  const cell = s.weapons.find((x) => x.def.kind === 'missiles' && x.ammo > 0 && x.hp > 0.3);
  if (!cell || cell.def.kind !== 'missiles') return { tof: Infinity, ok: false };
  const M = MISSILES[cell.def.missile];
  const R = dist(s.p, target.p);
  const toward = [target.p[0] - s.p[0], target.p[1] - s.p[1]];
  const closing = -((target.v[0] - s.v[0]) * toward[0] + (target.v[1] - s.v[1]) * toward[1]) / Math.max(1, R);
  const vc = M.dv * 0.5 + Math.max(0, closing);
  const zone = Math.min(R, 2.5e6);
  return { tof: (R - zone) / vc + zone / (vc + 0.35 * M.dv) + 60, ok: true };
}

function planStrike(w: World, side: 'B' | 'R', ships: number[], target: number, perShip: number, tot: number): string {
  const tr = w.tracks[side][String(target)];
  if (!tr) return 'No track on that target';
  let n = 0;
  for (const id of ships) {
    const s = w.ships.find((x) => x.id === id && x.alive && x.side === side);
    if (!s) continue;
    const est = strikeEstimate(w, s, tr);
    if (!est.ok) continue;
    const t = Math.max(w.t, tot - est.tof);
    w.sched.push({ t, side, ship: s.id, target, count: perShip, tot });
    n++;
  }
  if (!n) return 'No ship in the strike has missiles';
  w.log.push({ t: w.t, side, msg: `Strike scheduled on track ${target}: ${n} ships × ${perShip}, time on target ${(tot / 3600).toFixed(2)} h`, kind: 'event' });
  return 'ok';
}

// ------------------------------------------------------------ save, load, replay
export const serialize = (w: World): string => JSON.stringify(w);
export function deserialize(json: string): World {
  const w = JSON.parse(json) as World;
  if (!w.version || !w.ships) throw new Error('Not a SpaceOps save');
  return w;
}

/** Re-derive class data after loading (designs travel with the save). */
export function rehydrate(w: World): World {
  for (const s of w.ships) { s.der = derive(s.design, s.side === 'N' ? NEUTRAL_TECH : NAVIES[s.side].tech); emconDefaults(s); }
  return w;
}

export function runTo(w: World, t: number, maxSteps = 1e7): void {
  let n = 0;
  while (!w.over && w.t < t && n++ < maxSteps) step(w, t - w.t);
}

export { norm };

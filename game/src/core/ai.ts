/**
 * Doctrine autopilots (design document §16): every ship whose order is 'doctrine' is flown by
 * its role. The player's ships use the same doctrines until the player gives an order, so a
 * battle can be planned in advance and taken over at the decisive moment.
 *
 * Atlantic Federation: Needle + Wall (pickets triangulate, a laser wall holds the depot).
 * Meridian Commonwealth: Swarm + Salvo (mass-driver drones, missile barges, a hidden plan).
 */
import { MISSILES, MissileType } from './components';
import { armed } from './damage';
import { dist, norm, sub, V3, unit, add, scale } from './vec';
import { inboundMissiles, launchMissile, Hooks } from './combat';
import { Rng } from './rng';
import { refState, planTransfer, accelOf } from './pilot';
import { Order, Ship, Track, World } from './world';
import { hooks, command } from './sim';
import { lambert } from './lambert';
import { railState, moonPos } from './bodies';
import { cos, sin } from './dmath';

const H_OF = (w: World): Hooks => hooks(w);

export function doctrine(w: World, rng: Rng): void {
  const H = H_OF(w);
  for (const s of w.ships) {
    if (!s.alive) continue;
    if (s.side === 'N') { civil(w, s); continue; }
    defensive(w, s, H);
    if (s.order.type !== 'doctrine') continue;
    switch (s.role) {
      case 'defend': defend(w, s, H); break;
      case 'picket': picket(w, s); break;
      case 'reinforce': reinforce(w, s, H); break;
      case 'strike': strike(w, s, H); break;
      case 'shadow': shadow(w, s, H); break;
      case 'mimic': mimic(w, s, H); break;
      case 'swarm': swarm(w, s, H); break;
      case 'escort': escort(w, s, H); break;
      case 'cutter': cutter(w, s, H); break;
      case 'converge': converge(w, s, H); break;
    }
  }
  fireControl(w, 'R');
  if (w.scenario === 'taskforce') fireControl(w, 'B'); // a task-force commander coordinates strikes too
  massDriver(w);
}

/**
 * Salvo doctrine: pick the most valuable well-tracked target and schedule launches from every
 * ship in range so that the missiles arrive together (time on target) and saturate the lasers.
 */
function fireControl(w: World, side: 'B' | 'R'): void {
  if ((w.flags[`fc_${side}`] ?? 0) > w.t) return;
  w.flags[`fc_${side}`] = w.t + 120;
  const T = w.tracks[side];
  const capable = w.ships.filter((s) => s.alive && s.side === side && s.order.type === 'doctrine' && s.roe !== 'hold' &&
    s.weapons.some((x) => x.def.kind === 'missiles' && x.ammo > 0 && x.hp > 0.3));
  const shooters = capable.filter((s) => !['waiting', 'staging', 'disguised', 'cold'].includes(s.phase) && w.t >= s.nextSalvo);
  if (!shooters.length) return;
  const neutralNear = (tr: Track) => Object.values(T).some((o) => o.ident === 'N' && o.id !== tr.id && dist(o.p, tr.p) < 2e6);
  const cands = Object.values(T).filter((tr) => tr.kind === 'ship' && tr.ident === 'H' && tr.err < 2e4 && !neutralNear(tr) && committed(w, side, tr.id) < 6);
  if (!cands.length) return;
  cands.sort((a, b) => value(w, b) - value(w, a));
  const targets = cands.slice(0, side === 'R' && w.coa === 'screen' ? 1 : 3); // the massed screen strike saturates one ship
  // one strike: every shooter in range fires its load, spread over the targets, all arriving together
  const plan: { s: Ship; tof: number; n: number; tgt: Track }[] = [];
  for (const s of shooters) {
    const cells = s.weapons.filter((x) => x.def.kind === 'missiles' && x.ammo > 0 && x.hp > 0.3);
    const ammo = cells.reduce((a, c) => a + c.ammo, 0);
    const M = MISSILES[(cells[0].def as { missile: MissileType }).missile];
    const maxR = s.cls === 'Kestrel' ? 3e7 : 2e7;
    const inRange = targets.filter((t) => dist(s.p, t.p) <= maxR);
    if (!inRange.length) continue;
    const load = Math.min(ammo, s.cls === 'Kestrel' ? 20 : s.cls === 'Mote' ? 3 : 12);
    inRange.forEach((tgt, k) => {
      const n = Math.floor(load / inRange.length) + (k < load % inRange.length ? 1 : 0);
      if (n <= 0) return;
      const R = dist(s.p, tgt.p);
      const toward = sub(tgt.p, s.p);
      const closing = -((tgt.v[0] - s.v[0]) * toward[0] + (tgt.v[1] - s.v[1]) * toward[1]) / Math.max(1, R);
      const vc = M.dv * 0.5 + Math.max(0, closing);
      const zone = Math.min(R, 2.5e6);
      plan.push({ s, tof: (R - zone) / vc + zone / (vc + 0.35 * M.dv) + 60, n, tgt });
    });
  }
  if (!plan.length) return;
  const total = plan.reduce((a, p) => a + p.n, 0);
  const ready = new Set(plan.map((p) => p.s.id)).size;
  const firstSeen = w.flags[`fcFirst_${side}`] ?? (w.flags[`fcFirst_${side}`] = w.t);
  const close = Math.min(...plan.map((p) => dist(p.s.p, p.tgt.p)));
  const big = capable.filter((s) => s.cls !== 'Mote').length;
  const readyBig = new Set(plan.filter((p) => p.s.cls !== 'Mote').map((p) => p.s.id)).size;
  if (readyBig < big * 0.7 && w.t - firstSeen < 3 * 3600 && close > 6e6) return; // mass the strike
  const arrive = w.t + Math.max(...plan.map((p) => p.tof));
  for (const p of plan) {
    w.sched.push({ t: arrive - p.tof, side, ship: p.s.id, target: p.tgt.id, count: p.n, tot: arrive });
    p.s.nextSalvo = w.t + 3600;
  }
  delete w.flags[`fcFirst_${side}`];
  w.log.push({ t: w.t, side, msg: `Strike planned: ${total} missiles from ${ready} ships on ${targets.length} targets, time on target H+${(arrive / 3600).toFixed(2)}`, kind: 'event' });
}

/** Reactions every ship makes on its own: decoys, radiators, lidar (EMCON). */
function defensive(w: World, s: Ship, H: Hooks): void {
  const th = inboundMissiles(w, s);
  const urgent = th.find((x) => x.tgo < 150);
  if (urgent && s.decoys > 0 && w.t >= s.nextDecoy && s.autoDecoy) {
    command(w, s.side as 'B' | 'R', { c: 'decoy', ship: s.id }, false);
    s.nextDecoy = w.t + 90;
  }
  if (s.order.type !== 'doctrine' || s.postureBy === 'player') return;
  // AI ships keep their own thresholds (below the sink rule) and do not light lidar on a missile
  // alone: they go to the posture that matches what v0.3 doctrine did
  s.rules.missile = false; s.rules.hit = false; s.rules.sink = true;
  // radiators: retract when missiles are close and the sink has room; shadow ships run cold
  const sinkFrac = s.heat / s.design.sinkJ;
  const wantCold = s.role === 'shadow' && (s.phase === 'cold' || s.phase === 'run');
  const radiators = !((urgent && sinkFrac < 0.6) || (wantCold && sinkFrac < 0.85));
  // lidar only when a fight is near (it is heard far away)
  const T = w.tracks[s.side as 'B' | 'R'];
  let near = Infinity;
  for (const k in T) { const tr = T[k]; if (tr.kind === 'ship' && (tr.ident === 'H' || tr.ident === 'S')) near = Math.min(near, dist(tr.p, s.p)); }
  const lidar = near < 6e7 && s.design.lidarW > 0 && s.phase !== 'cold' && s.phase !== 'disguised';
  const want = radiators ? (lidar ? 'active' : 'quiet') : (lidar ? 'battle' : 'dark');
  if (s.posture !== want) { s.posture = want; s.broken = {}; }
  s.postureBy = 'auto';
}

function hostiles(w: World, s: Ship, maxR: number, allowSuspect = false): Track[] {
  const T = w.tracks[s.side as 'B' | 'R'];
  const out: Track[] = [];
  for (const k in T) {
    const tr = T[k];
    if (tr.kind !== 'ship' || tr.q < 2) continue;
    if (!(tr.ident === 'H' || (allowSuspect && tr.ident === 'S'))) continue;
    if (dist(tr.p, s.p) <= maxR) out.push(tr);
  }
  out.sort((a, b) => dist(a.p, s.p) - dist(b.p, s.p));
  return out;
}

function committed(w: World, side: 'B' | 'R', target: number): number {
  return w.missiles.filter((m) => m.side === side && m.target === target).length;
}

/** Salvo doctrine: fire enough missiles to saturate, then wait to see what leaks. */
function salvo(w: World, s: Ship, H: Hooks, maxR: number, size: number): void {
  if (w.t < s.nextSalvo || s.roe === 'hold') return;
  const cells = s.weapons.filter((x) => x.def.kind === 'missiles' && x.ammo > 0 && x.hp > 0.3);
  if (!cells.length) return;
  const targets = hostiles(w, s, maxR);
  // prefer big ships the side has not already saturated
  // collateral check: hold fire on targets with a neutral close by (seekers lock the brightest)
  const T = w.tracks[s.side as 'B' | 'R'];
  const neutralNear = (tr: Track) => Object.values(T).some((o) => o.ident === 'N' && o.id !== tr.id && dist(o.p, tr.p) < 2e6);
  // fire only on tracks good enough for the missiles' divert budget
  const t = targets.filter((tr) => tr.cls !== 'Missile' && tr.err < 2e4 && committed(w, s.side as 'B' | 'R', tr.id) < size && !neutralNear(tr))
    .sort((a, b) => value(w, b) - value(w, a))[0];
  if (!t) return;
  const n = Math.min(size, cells.reduce((a, c) => a + c.ammo, 0));
  command(w, s.side as 'B' | 'R', { c: 'salvo', ship: s.id, target: t.id, count: n }, false);
  s.nextSalvo = w.t + 240;
}

/** Target value: what it is worth over how hard it is to hit (point defence it carries). */
function value(w: World, tr: Track): number {
  const s = w.ships.find((x) => x.id === tr.id);
  if (!s) return 0;
  const known = tr.cls === s.cls;
  const cost = known ? s.der.cost : 300;
  const pd = known ? s.weapons.filter((x) => x.hp > 0.3 && (x.def.kind === 'flak' || x.def.kind === 'laser')).length : 2;
  return cost / (1 + pd);
}

function stationOrder(s: Ship): Order {
  return s.station ? { type: 'hold', ref: s.station, drive: 'transit' } : { type: 'coast' };
}

function defend(w: World, s: Ship, H: Hooks): void {
  s.phase = 'defend';
  salvo(w, s, H, 2e7, s.cls === 'Constellation' ? 4 : 3);
  // coilgun frigates close on hostiles that come near the depot
  if (s.weapons.some((x) => x.def.kind === 'coilgun' && x.ammo > 0)) {
    const depot = w.structs.find((x) => x.kind === 'depot')!;
    const tgt = hostiles(w, s, 1.5e7).find((tr) => dist(tr.p, depot.p) < 1e7);
    if (tgt && accelOf(s, 'kick') > 0) {
      s.phase = 'intercept';
      s.auto = { type: 'hold', ref: { kind: 'track', id: tgt.id }, drive: dist(tgt.p, s.p) < 4e6 ? 'kick' : 'transit' };
      return;
    }
  }
  if (s.auto.type !== 'hold' || s.auto.ref.kind !== 'lpoint' && s.auto.ref.kind !== 'ent') s.auto = stationOrder(s);
}

/** Task force: fly to the assigned station off the objective, arriving on time, then hold it and fight. */
function converge(w: World, s: Ship, H: Hooks): void {
  if (!s.station) { s.role = 'defend'; return; }
  if (s.phase !== 'transit') {
    s.auto = planTransfer(w, s, s.station, Math.max(2, ((s.arriveT ?? w.t + 12 * 3600) - w.t) / 3600), 'transit').order;
    s.phase = 'transit';
  }
  if (s.auto.type === 'hold') { s.role = s.weapons.length ? 'defend' : 'picket'; s.phase = s.role; }
  salvo(w, s, H, 2e7, s.cls === 'Constellation' ? 4 : 3);
}

function picket(w: World, s: Ship): void {
  s.phase = 'picket';
  if (s.auto.type !== 'hold') s.auto = stationOrder(s);
}

function reinforce(w: World, s: Ship, H: Hooks): void {
  if (s.goT != null && w.t < s.goT) { s.phase = 'waiting'; return; }
  if (s.phase !== 'transit' && s.phase !== 'defend') {
    const depot = w.structs.find((x) => x.kind === 'depot')!;
    const plan = planTransfer(w, s, { kind: 'ent', id: depot.id, offset: [0, -3e5, 0] }, (s.arriveT! - w.t) / 3600, 'transit');
    s.auto = plan.order;
    s.phase = 'transit';
  }
  if (s.phase === 'transit' && s.auto.type === 'hold') { s.role = 'defend'; s.phase = 'defend'; }
  salvo(w, s, H, 2e7, 3);
}

function strike(w: World, s: Ship, H: Hooks): void {
  const depot = w.structs.find((x) => x.kind === 'depot')!;
  if (w.t < (s.goT ?? 0)) { s.phase = 'staging'; return; }
  if (s.phase === 'staging' || s.phase === '') {
    // converge from several bearings so the defenders cannot keep their armoured bows on every threat
    const k = w.ships.filter((x) => x.side === 'R' && x.role === 'strike' && x.cls === s.cls).indexOf(s);
    const ang = (s.cls === 'Kestrel' ? [-1.2, 0, 1.2, -0.6, 0.6] : [-0.5, 0.5, 0])[k % (s.cls === 'Kestrel' ? 5 : 3)];
    const R = s.cls === 'Kestrel' ? 1.8e7 : 1.2e7;
    const off: V3 = [R * cos(ang), R * sin(ang), 0];
    s.auto = planTransfer(w, s, { kind: 'ent', id: depot.id, offset: off }, Math.max(4, ((s.arriveT ?? w.t + 14 * 3600) - w.t) / 3600), 'transit').order;
    s.phase = 'approach';
  }
  // after the salvos, Ridgebacks close to laser range of the depot defenders
  // close to laser range only once the strikes have hurt the defenders, or for a final assault
  const T = w.tracks.R;
  const defenders = Object.values(T).filter((tr) => tr.kind === 'ship' && tr.ident === 'H' && dist(tr.p, depot.p) < 5e6);
  const hurt = w.ships.some((b) => b.side === 'B' && (b.killed || b.structure < b.structureMax * 0.6 || b.sub.radiators < 0.5));
  const ready = defenders.length <= 1 || hurt || w.t > 38 * 3600;
  if (s.cls === 'Ridgeback' && s.phase === 'approach' && w.t > (s.arriveT ?? Infinity) + 1800 && ready) {
    s.auto = { type: 'hold', ref: { kind: 'ent', id: depot.id, offset: [1.5e6, 0, 0] }, drive: 'transit' };
    s.phase = 'close';
  }
}

function shadow(w: World, s: Ship, H: Hooks): void {
  const depot = w.structs.find((x) => x.kind === 'depot')!;
  if (w.t < (s.goT ?? 0)) { s.phase = 'waiting'; return; }
  if (s.phase === 'waiting') {
    // kick out of lunar orbit toward the depot side, then run on the fusion drive
    const to = sub(depot.p, s.p);
    const n = norm(to);
    s.auto = { type: 'burn', dir: [to[0] / n, to[1] / n, 0], dv: 450, drive: 'kick' };
    s.phase = 'cold';
    return;
  }
  if (s.phase === 'cold' && s.auto.type !== 'burn') {
    const off: V3 = [2.5e6 + (s.id % 3) * 1e6, (s.id % 2 ? 1 : -1) * 1.5e6, 0];
    s.auto = { type: 'transfer', ref: { kind: 'ent', id: depot.id, offset: off }, arrive: s.arriveT!, drive: 'transit', replan: 0, pass: s.cls === 'Kestrel' ? 900 : 1300 };
    s.phase = 'run';
  }
  const hs = hostiles(w, s, 2e7);
  if (hs.length && (s.phase === 'run' || s.phase === 'attack')) {
    s.phase = 'attack';
  }
}

function mimic(w: World, s: Ship, H: Hooks): void {
  const depot = w.structs.find((x) => x.kind === 'depot')!;
  const r = dist(s.p, depot.p);
  const blown = Object.values(w.tracks.B).some((tr) => tr.id === s.id && tr.ident === 'H');
  if (s.phase === '' ) {
    s.spoofing = true; s.transponder = `Freighter ${s.name.split(' ').pop()}`;
    s.auto = planTransfer(w, s, { kind: 'ent', id: depot.id, offset: [1.2e6 + (s.id % 4) * 3e5, (s.id % 2 ? 1 : -1) * 4e5, 0] }, (s.arriveT! - w.t) / 3600, 'transit').order;
    s.phase = 'disguised';
  }
  if (s.phase === 'disguised' && (r < (s.mimicUntil ?? 8e6) || blown)) {
    s.phase = 'attack'; s.spoofing = false; s.transponder = '';
    H.log('R', `${s.name} drops its disguise`, 'event');
  }
  if (s.phase === 'attack') {
    const tgt = hostiles(w, s, 2e7)[0];
    if (tgt && s.cls === 'Ridgeback') s.auto = { type: 'hold', ref: { kind: 'track', id: tgt.id }, drive: 'kick' };
  }
}

function swarm(w: World, s: Ship, H: Hooks): void {
  s.phase = 'swarm';
}

/** Tutorial escort: keep station on the freighter, and step between her and any hostile. */
function escort(w: World, s: Ship, H: Hooks): void {
  const fr = w.ships.find((x) => x.id === w.flags.marigold && x.alive);
  if (!fr) { s.phase = 'alone'; return; }
  const T = w.tracks[s.side as 'B' | 'R'];
  const threat = Object.values(T).filter((tr) => tr.kind === 'ship' && tr.ident === 'H' && dist(tr.p, fr.p) < 3e7).sort((a, b) => dist(a.p, fr.p) - dist(b.p, fr.p))[0];
  if (threat) {
    const u = unit(sub(threat.p, fr.p));
    s.auto = { type: 'hold', ref: { kind: 'ent', id: fr.id, offset: scale(u, 5e4) }, drive: dist(s.p, fr.p) > 1e6 ? 'kick' : 'transit' }; // inside 100 km: boarding impossible
    s.phase = 'interpose';
  } else if (s.auto.type !== 'hold' || s.phase !== 'escort') { s.auto = stationOrder(s); s.phase = 'escort'; }
  salvo(w, s, H, 1.5e7, 3);
}

/** Tutorial cutter: run dark, then dash to the freighter on the kick stage and board her. */
function cutter(w: World, s: Ship, H: Hooks): void {
  const fr = w.ships.find((x) => x.id === s.dest && x.alive && x.side === 'N');
  if (!fr) { s.phase = 'withdraw'; s.auto = { type: 'coast' }; return; }
  if (w.t < (s.goT ?? 0)) { s.phase = 'lurking'; return; }
  if (s.phase === 'lurking' || s.phase === '') {
    s.auto = { type: 'hold', ref: { kind: 'ent', id: fr.id }, drive: 'transit' }; // chase her on the racing drive
    s.phase = 'dash';
    H.log('R', `${s.name} burns for Marigold`, 'info');
  }
  // an armed escort close to the freighter: fight it with what the cutter has
  const T = w.tracks.R;
  const esc = Object.values(T).find((tr) => tr.kind === 'ship' && tr.ident === 'H' && dist(tr.p, fr.p) < 1e5);
  if (esc && dist(s.p, fr.p) < 6e6 && w.t >= s.nextSalvo) {
    command(w, 'R', { c: 'salvo', ship: s.id, target: esc.id, count: 2 }, false);
    s.nextSalvo = w.t + 3600;
    s.phase = 'fighting';
  }
  if (s.kickProp < s.design.kick.propKg * 0.08 && dist(s.p, fr.p) > 5e5) { s.phase = 'withdraw'; s.auto = { type: 'coast' }; }
}

function civil(w: World, s: Ship): void {
  if (s.order.type !== 'doctrine') return;
  if (s.role === 'convoy' && s.phase === '' && s.dest != null) {
    s.auto = planTransfer(w, s, { kind: 'ent', id: s.dest, offset: [-3e5, 2e5, 0] }, (s.arriveT! - w.t) / 3600, 'transit').order;
    s.phase = 'inbound';
    return;
  }
  if (s.phase === '' && s.dest != null) {
    // traffic control holds freighters at an anchorage 12,000 km from the depot while the crisis lasts
    s.auto = planTransfer(w, s, { kind: 'ent', id: s.dest, offset: [(s.id % 3 - 1) * 2e6, (s.id % 2 ? 1 : -1) * 1.2e7, 0] }, (s.arriveT! - w.t) / 3600, 'transit').order;
    s.phase = 'en route';
  }
}

/** The lunar mass driver launches Motes (and Lantern decoy canisters) on a schedule. */
function massDriver(w: World): void {
  const term = w.structs.find((x) => x.kind === 'terminal');
  const depot = w.structs.find((x) => x.kind === 'depot');
  if (!term || !depot || term.hp <= 25) return;
  const sched = w.flags.mdNext ?? Infinity;
  if (w.t < sched || (w.flags.mdLeft ?? 0) <= 0) return;
  const tof = w.flags.mdTof ?? 9 * 3600;
  const k = w.flags.mdLeft;
  const off: V3 = [2.0e7 + (k % 4) * 1.5e6, ((k % 3) - 1) * 4e6, 0];
  const tgtShip = w.flags.mdTarget ? w.ships.find((x) => x.id === w.flags.mdTarget && x.alive) : undefined;
  const goal = tgtShip
    ? { p: add(add(tgtShip.p, scale(tgtShip.v, tof)), [((k % 3) - 1) * 3e6, 4e6, 0] as V3) }
    : refState(w, { kind: 'ent', id: depot.id, offset: off }, 'R', w.t + tof)!;
  const [p0, vT] = railState(term.rail, w.t);
  // first guess: lunar escape speed straight up plus the average speed to the goal
  const m = moonPos(w.t), up = unit(sub(p0, m)), d = sub(goal.p, p0);
  const guess: V3 = add(add(vT, scale(up, 2300)), scale(d, 1 / tof));
  const sol = lambert(p0, goal.p, w.t, tof, guess, 5e4);
  if (!sol.ok) { w.flags.mdNext = w.t + 300; return; }
  const decoy = k % 3 === 0;
  if (decoy) {
    w.decoys.push({ id: w.nextId++, side: 'R', parent: term.id, mimics: 'Mote', p: [...p0] as V3, v: sol.v0, die: w.t + tof + 6 * 3600, sig: 2e5, alive: true });
  } else {
    spawnMote(w, p0, sol.v0, k);
  }
  w.flags.mdLeft = k - 1;
  w.flags.mdNext = w.t + (w.flags.mdGap ?? 600);
}

let spawnMoteImpl: (w: World, p: V3, v: V3, k: number) => void = () => {};
export function setMoteSpawner(f: (w: World, p: V3, v: V3, k: number) => void): void { spawnMoteImpl = f; }
function spawnMote(w: World, p: V3, v: V3, k: number): void { spawnMoteImpl(w, p, v, k); }
export { armed, launchMissile, lambert };

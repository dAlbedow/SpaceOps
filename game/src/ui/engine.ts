/**
 * The simulation host. Runs inside a Web Worker (or on the main thread when workers are not
 * available) and talks to the interface only through messages: commands in, snapshots out.
 */
import { newWorld, newEscort, newTaskForce, briefing, replay, COAS, CoaId } from '../core/scenario';
import { heatBudget, HeatBudget, lidarHeardRange, postureLabel, seenAt } from '../core/emcon';
import { dist } from '../core/vec';
import { solutionOf, Solution } from '../core/solution';
import { step, command, serialize, deserialize, rehydrate } from '../core/sim';
import { planTransfer } from '../core/pilot';
import { trajectory } from '../core/lambert';
import { DESIGNS, Design } from '../core/components';
import { volleyLeakMC } from '../core/physics';
import { Command, RefPoint, World, DriveSel } from '../core/world';
import { V3 } from '../core/vec';
import { engagementPlan, EngageReport } from '../core/engage';

export type InMsg =
  | { type: 'new'; seed: number; player: 'B' | 'R'; coa?: CoaId; designs?: Record<string, Design>; scenario?: 'lagrange' | 'escort' | 'taskforce'; classic?: boolean }
  | { type: 'speed'; x: number }
  | { type: 'advance'; seconds: number }
  | { type: 'irq'; settings: Irq }
  | { type: 'cmd'; cmd: Command }
  | { type: 'save' }
  | { type: 'load'; json: string }
  | { type: 'replay'; json: string }
  | { type: 'exportReplay' }
  | { type: 'plan'; ship: number; ref: RefPoint; hours: number; drive: DriveSel; id: number }
  | { type: 'leak'; n: number; ph: number; volleys: number; id: number }
  | { type: 'engage'; ship: number; track: number; mode: 'pass' | 'standoff'; standoff: number; drive: DriveSel; id: number };

export type OutMsg =
  | { type: 'snap'; snap: Snapshot }
  | { type: 'saved'; json: string; name: string }
  | { type: 'planned'; id: number; dv: number; ok: boolean; minHours: number; path: V3[]; order: unknown; miss: number; avail: number }
  | { type: 'leak'; id: number; pAny: number; mean: number }
  | { type: 'engaged'; id: number; report: EngageReport }
  | { type: 'error'; msg: string }
  | { type: 'slow'; why: string }
  | { type: 'stopped'; why: string; t: number };

/** Which events interrupt time (Aurora-style). */
export interface Irq { contact: boolean; launch: boolean; hit: boolean; arrival: boolean; event: boolean }
export const IRQ_DEFAULT: Irq = { contact: true, launch: true, hit: true, arrival: true, event: true };

export interface Snapshot {
  t: number; endT: number; speed: number; player: 'B' | 'R'; over: boolean; result: string;
  ships: World['ships']; tracks: World['tracks']['B']; missiles: World['missiles']; enemyMissileIds: number[];
  decoys: World['decoys']; structs: World['structs']; log: World['log']; score: World['score'];
  control: World['control']; brief: string; coa: string; intel: string; coaName: string; seed: number;
  truth?: { ships: World['ships']; tracksAtEnd: World['tracks']['B'] };
  sched: number; stats: World['stats']; advanceTo: number | null; irq: Irq;
  scenario: World['scenario']; flags: Record<string, number>;
  emcon: Record<number, EmconView>;
  ao: boolean; sol: Record<number, Solution>; // v0.5: angles-only tracking and each track's solution
}

/** Per own ship: posture, heat budget, where hostile tracks probably see it, how far its lidar is heard. */
export interface EmconView { label: string; budget: HeatBudget; seen: { track: number; r: number; at: number }[]; heard: number }

export class Engine {
  w: World | null = null;
  speed = 0;
  last = 0;
  emit: (m: OutMsg) => void;
  lastEvent = 0;
  seenHostile = new Set<number>();
  advanceTo: number | null = null;
  irq: Irq = { ...IRQ_DEFAULT };
  prevOrders = new Map<number, string>();
  prevHull = new Map<number, number>();
  constructor(emit: (m: OutMsg) => void) { this.emit = emit; }

  handle(m: InMsg): void {
    try {
      switch (m.type) {
        case 'new': {
          if (m.designs) for (const [k, d] of Object.entries(m.designs)) DESIGNS[k] = d;
          this.w = m.scenario === 'escort' ? newEscort(m.seed, !!m.classic) : m.scenario === 'taskforce' ? newTaskForce(m.seed, m.player, !!m.classic) : newWorld(m.seed, m.player, m.coa, !!m.classic);
          this.speed = 0; this.advanceTo = null; this.seenHostile.clear(); this.prevOrders.clear(); this.prevHull.clear(); this.prime(); this.snap(); break;
        }
        case 'speed': this.speed = m.x; this.advanceTo = null; this.snap(); break;
        case 'advance': if (this.w && !this.w.over) { this.speed = 0; this.prime(); this.advanceTo = this.w.t + m.seconds; } this.snap(); break;
        case 'irq': this.irq = { ...m.settings }; this.snap(); break;
        case 'cmd': if (this.w) { const r = command(this.w, this.w.player, m.cmd); if (r !== 'ok') this.emit({ type: 'error', msg: r }); this.snap(); } break;
        case 'save': if (this.w) this.emit({ type: 'saved', json: serialize(this.w), name: `spaceops-save-H${Math.floor(this.w.t / 3600)}.json` }); break;
        case 'load': this.w = rehydrate(deserialize(m.json)); this.speed = 0; this.snap(); break;
        case 'exportReplay': if (this.w) this.emit({ type: 'saved', name: `spaceops-replay-seed${this.w.seed}.json`, json: JSON.stringify({ kind: 'spaceops-replay', version: this.w.version, scenario: this.w.scenario, seed: this.w.seed, player: this.w.player, coa: this.w.coa, t: this.w.t, orders: this.w.orders, ao: !!this.w.flags.ao }) }); break;
        case 'replay': {
          const r = JSON.parse(m.json);
          if (r.kind !== 'spaceops-replay') throw new Error('Not a SpaceOps replay');
          this.w = replay(r.seed, r.player, r.coa, r.orders, r.t, r.scenario ?? 'lagrange', !r.ao); // replays from before v0.5 carry no 'ao': classic sensors
          this.speed = 0; this.snap(); break;
        }
        case 'plan': {
          if (!this.w) return;
          const s = this.w.ships.find((x) => x.id === m.ship);
          if (!s) return;
          const pl = planTransfer(this.w, s, m.ref, m.hours, m.drive);
          const path = m.drive === 'kick' ? trajectory(s.p, pl.v0, this.w.t, m.hours * 3600, 90).map((x) => x.p) : [];
          this.emit({ type: 'planned', id: m.id, dv: pl.dv, ok: pl.ok, minHours: pl.minHours, path, order: pl.order, miss: pl.miss, avail: pl.avail ?? 0 });
          break;
        }
        case 'engage': {
          if (!this.w) return;
          const s = this.w.ships.find((x) => x.id === m.ship && x.alive);
          const tr = this.w.tracks[this.w.player][String(m.track)];
          if (!s || !tr) { this.emit({ type: 'error', msg: 'Select one of your ships and a tracked contact' }); return; }
          this.emit({ type: 'engaged', id: m.id, report: engagementPlan(this.w, s, tr, m.mode, m.standoff, m.drive === 'kick' ? 'kick' : 'transit') });
          break;
        }
        case 'leak': { const r = volleyLeakMC(m.n, m.ph, m.volleys, m.n, undefined, 4000, 3); this.emit({ type: 'leak', id: m.id, pAny: r.pAny, mean: r.mean }); break; }
      }
    } catch (e) { this.emit({ type: 'error', msg: String((e as Error).message || e) }); }
  }

  /** Remember the state that interrupts are measured against. */
  prime(): void {
    const w = this.w;
    if (!w) return;
    for (const k in w.tracks[w.player]) { const tr = w.tracks[w.player][k]; if (tr.ident === 'H' || tr.ident === 'S' || tr.kind === 'missile') this.seenHostile.add(tr.id); }
    for (const s of w.ships) if (s.side === w.player) { this.prevOrders.set(s.id, orderKey(s)); this.prevHull.set(s.id, s.structure + s.radArea / 100 + s.sub.sensors); }
  }

  /** The first interrupt since the last check, or ''. */
  interrupt(nLog: number): string {
    const w = this.w!;
    const P = w.player;
    const fresh = w.log.slice(nLog).filter((l) => l.side === P || l.side === 'all');
    if (this.irq.event) { const e = fresh.find((l) => l.kind === 'kill' || l.kind === 'roe' || l.kind === 'event'); if (e) return e.msg; }
    let why = '';
    for (const k in w.tracks[P]) {
      const tr = w.tracks[P][k];
      if (this.seenHostile.has(tr.id)) continue;
      if (w.t < 60) { this.seenHostile.add(tr.id); continue; } // the opening picture is not news
      if (tr.kind === 'missile' && this.irq.launch) { this.seenHostile.add(tr.id); why = why || 'Missile launch detected'; }
      else if (tr.kind !== 'missile' && (tr.ident === 'H' || tr.ident === 'S' || tr.ident === 'U') && this.irq.contact) { this.seenHostile.add(tr.id); why = why || `New contact: track ${tr.id} (${tr.ident === 'H' ? 'hostile' : tr.ident === 'S' ? 'suspect' : 'unknown'})`; }
    }
    if (why) return why;
    for (const s of w.ships) {
      if (s.side !== P) continue;
      const hull = s.structure + s.radArea / 100 + s.sub.sensors;
      const ph = this.prevHull.get(s.id);
      this.prevHull.set(s.id, hull);
      if (this.irq.hit && ph != null && hull < ph - 1e-6) return `${s.name} has been hit`;
      const ok = orderKey(s), po = this.prevOrders.get(s.id);
      this.prevOrders.set(s.id, ok);
      if (this.irq.arrival && po && po !== ok && /transfer|node|burn/.test(po) && !/transfer|node|burn/.test(ok)) return `${s.name}: ${po.startsWith('node') || po.startsWith('burn') ? 'burn complete' : 'arrived'}`;
    }
    return '';
  }

  /** Advance by real elapsed milliseconds at the current speed, within a wall-clock budget. */
  tick(realMs: number): void {
    const w = this.w;
    if (!w || w.over) return;
    if (this.advanceTo != null) {
      // turn mode: run flat out until the turn ends or something interrupts it
      const t0 = performance.now();
      while (!w.over && w.t < this.advanceTo && performance.now() - t0 < 40) {
        const n = w.log.length;
        step(w); // uncapped steps keep replays exact; a turn may overrun by one step
        const why = this.interrupt(n);
        if (why) { this.advanceTo = null; this.emit({ type: 'stopped', why, t: w.t }); this.snap(); return; }
      }
      if (w.over || w.t >= this.advanceTo) { this.advanceTo = null; this.emit({ type: 'stopped', why: w.over ? 'Scenario over' : 'Turn complete', t: w.t }); this.snap(); }
      return;
    }
    if (this.speed <= 0) return;
    const target = w.t + (this.speed * Math.min(realMs, 250)) / 1000;
    const t0 = performance.now();
    const nLog = w.log.length;
    while (w.t < target && !w.over && performance.now() - t0 < 24) step(w);
    // decisive-moment auto-slow (D6) uses the same interrupts
    const why = this.interrupt(nLog);
    if (why && this.speed > 30) { this.speed = 30; this.emit({ type: 'slow', why }); }
  }

  snap(): void {
    const w = this.w;
    if (!w) return;
    const P = w.player;
    const own = w.ships.filter((s) => s.side === P);
    const snap: Snapshot = {
      t: w.t, endT: w.endT, speed: this.speed, player: P, over: w.over, result: w.result,
      ships: own, tracks: w.tracks[P], missiles: w.missiles.filter((m) => m.side === P), enemyMissileIds: [],
      decoys: w.decoys.filter((d) => d.side === P), structs: w.structs,
      log: w.log.filter((l) => l.side === P || l.side === 'all').slice(-200), score: w.score, control: w.control,
      brief: briefing(w, P), coa: w.over || P === 'R' ? w.coa : '', intel: w.intel, coaName: COAS[(w.over || P === 'R' ? w.coa : w.intel) as CoaId]?.name ?? '', scenario: w.scenario, flags: { marigold: w.flags.marigold ?? 0, cutter: w.flags.cutter ?? 0, escortShip: w.flags.escortShip ?? 0, board: w.flags.board ?? 0 }, seed: w.seed,
      sched: w.sched.length, stats: w.stats, advanceTo: this.advanceTo, irq: this.irq, emcon: {}, ao: !!w.flags.ao, sol: {},
    };
    for (const s of own) {
      if (!s.alive) continue;
      const seen: EmconView['seen'] = [];
      for (const k in w.tracks[P]) {
        const tr = w.tracks[P][k];
        if (tr.kind !== 'ship' || tr.ident === 'F' || tr.ident === 'N' || tr.ident === 'D') continue;
        seen.push({ track: tr.id, r: seenAt(w, s, tr), at: dist(tr.p, s.p) });
      }
      seen.sort((a, b) => a.at - b.at);
      snap.emcon[s.id] = { label: postureLabel(s), budget: heatBudget(s), seen: seen.slice(0, 6), heard: lidarHeardRange(s) };
    }
    if (w.flags.ao) {
      const liveOwn = own.filter((s) => s.alive);
      for (const k in w.tracks[P]) {
        const tr = w.tracks[P][k];
        if (tr.kind === 'missile' || !liveOwn.length) continue;
        let v = liveOwn[0]; for (const s of liveOwn) if (dist(s.p, tr.p) < dist(v.p, tr.p)) v = s;
        snap.sol[tr.id] = solutionOf(w, tr, [v.p[0], v.p[1]]);
      }
    }
    if (w.over) snap.truth = { ships: w.ships, tracksAtEnd: w.tracks[P] };
    this.emit({ type: 'snap', snap });
  }
}

/** Entry for the worker build. */
export function workerMain(scope: { postMessage: (m: OutMsg) => void; onmessage: ((e: MessageEvent<InMsg>) => void) | null }): void {
  const eng = new Engine((m) => scope.postMessage(m));
  scope.onmessage = (e) => eng.handle(e.data);
  let last = performance.now(), lastSnap = 0;
  setInterval(() => {
    const now = performance.now();
    eng.tick(now - last);
    last = now;
    if (now - lastSnap > 60) { lastSnap = now; if (eng.speed > 0 || eng.advanceTo != null || eng.w?.over) eng.snap(); }
  }, 30);
}

function orderKey(s: World['ships'][number]): string {
  const o = s.order.type === 'doctrine' ? s.auto : s.order;
  return o.type + (o.type === 'transfer' || o.type === 'node' ? ':' + ('arrive' in o ? o.arrive : o.t) : '');
}

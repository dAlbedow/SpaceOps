/**
 * The simulation host. Runs inside a Web Worker (or on the main thread when workers are not
 * available) and talks to the interface only through messages: commands in, snapshots out.
 */
import { newWorld, briefing, replay, COAS, CoaId } from '../core/scenario';
import { step, command, serialize, deserialize, rehydrate } from '../core/sim';
import { planTransfer } from '../core/pilot';
import { trajectory } from '../core/lambert';
import { DESIGNS, Design } from '../core/components';
import { volleyLeakMC } from '../core/physics';
import { Command, RefPoint, World, DriveSel } from '../core/world';
import { V3 } from '../core/vec';

export type InMsg =
  | { type: 'new'; seed: number; player: 'B' | 'R'; coa?: CoaId; designs?: Record<string, Design> }
  | { type: 'speed'; x: number }
  | { type: 'cmd'; cmd: Command }
  | { type: 'save' }
  | { type: 'load'; json: string }
  | { type: 'replay'; json: string }
  | { type: 'exportReplay' }
  | { type: 'plan'; ship: number; ref: RefPoint; hours: number; drive: DriveSel; id: number }
  | { type: 'leak'; n: number; ph: number; volleys: number; id: number };

export type OutMsg =
  | { type: 'snap'; snap: Snapshot }
  | { type: 'saved'; json: string; name: string }
  | { type: 'planned'; id: number; dv: number; ok: boolean; minHours: number; path: V3[]; order: unknown; miss: number; avail: number }
  | { type: 'leak'; id: number; pAny: number; mean: number }
  | { type: 'error'; msg: string }
  | { type: 'slow'; why: string };

export interface Snapshot {
  t: number; endT: number; speed: number; player: 'B' | 'R'; over: boolean; result: string;
  ships: World['ships']; tracks: World['tracks']['B']; missiles: World['missiles']; enemyMissileIds: number[];
  decoys: World['decoys']; structs: World['structs']; log: World['log']; score: World['score'];
  control: World['control']; brief: string; coa: string; intel: string; coaName: string; seed: number;
  truth?: { ships: World['ships']; tracksAtEnd: World['tracks']['B'] };
  sched: number; stats: World['stats'];
}

export class Engine {
  w: World | null = null;
  speed = 0;
  last = 0;
  emit: (m: OutMsg) => void;
  lastEvent = 0;
  seenHostile = new Set<number>();
  constructor(emit: (m: OutMsg) => void) { this.emit = emit; }

  handle(m: InMsg): void {
    try {
      switch (m.type) {
        case 'new': {
          if (m.designs) for (const [k, d] of Object.entries(m.designs)) DESIGNS[k] = d;
          this.w = newWorld(m.seed, m.player, m.coa);
          this.speed = 0; this.seenHostile.clear(); this.snap(); break;
        }
        case 'speed': this.speed = m.x; this.snap(); break;
        case 'cmd': if (this.w) { const r = command(this.w, this.w.player, m.cmd); if (r !== 'ok') this.emit({ type: 'error', msg: r }); this.snap(); } break;
        case 'save': if (this.w) this.emit({ type: 'saved', json: serialize(this.w), name: `spaceops-save-H${Math.floor(this.w.t / 3600)}.json` }); break;
        case 'load': this.w = rehydrate(deserialize(m.json)); this.speed = 0; this.snap(); break;
        case 'exportReplay': if (this.w) this.emit({ type: 'saved', name: `spaceops-replay-seed${this.w.seed}.json`, json: JSON.stringify({ kind: 'spaceops-replay', version: this.w.version, seed: this.w.seed, player: this.w.player, coa: this.w.coa, t: this.w.t, orders: this.w.orders }) }); break;
        case 'replay': {
          const r = JSON.parse(m.json);
          if (r.kind !== 'spaceops-replay') throw new Error('Not a SpaceOps replay');
          this.w = replay(r.seed, r.player, r.coa, r.orders, r.t);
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
        case 'leak': { const r = volleyLeakMC(m.n, m.ph, m.volleys, m.n, undefined, 4000, 3); this.emit({ type: 'leak', id: m.id, pAny: r.pAny, mean: r.mean }); break; }
      }
    } catch (e) { this.emit({ type: 'error', msg: String((e as Error).message || e) }); }
  }

  /** Advance by real elapsed milliseconds at the current speed, within a wall-clock budget. */
  tick(realMs: number): void {
    const w = this.w;
    if (!w || w.over || this.speed <= 0) return;
    const target = w.t + (this.speed * Math.min(realMs, 250)) / 1000;
    const t0 = performance.now();
    const nLog = w.log.length;
    while (w.t < target && !w.over && performance.now() - t0 < 24) step(w);
    // decisive-moment auto-slow (D6): new hostile contacts, inbound missiles, kills
    const fresh = w.log.slice(nLog).filter((l) => (l.side === w.player || l.side === 'all') && (l.kind === 'kill' || l.kind === 'roe' || l.kind === 'event'));
    let why = fresh.length ? fresh[fresh.length - 1].msg : '';
    for (const k in w.tracks[w.player]) {
      const tr = w.tracks[w.player][k];
      if (tr.ident === 'H' && !this.seenHostile.has(tr.id)) { this.seenHostile.add(tr.id); if (tr.kind === 'missile') why = why || 'Missile launch detected'; else why = why || `New hostile contact: track ${tr.id}`; }
    }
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
      brief: briefing(w, P), coa: w.over || P === 'R' ? w.coa : '', intel: w.intel, coaName: COAS[(w.over || P === 'R' ? w.coa : w.intel) as CoaId].name, seed: w.seed,
      sched: w.sched.length, stats: w.stats,
    };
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
    if (now - lastSnap > 60) { lastSnap = now; if (eng.speed > 0 || eng.w?.over) eng.snap(); }
  }, 30);
}

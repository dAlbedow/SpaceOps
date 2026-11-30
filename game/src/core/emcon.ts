/**
 * Emission control (v0.4 "Silent running"): postures, break-silence rules, the heat budget and
 * the range at which the enemy probably sees us. Everything here is infrared and laser physics:
 * a hot hull glows, deployed radiators glow brighter (least when seen edge-on), lidar is heard
 * far beyond its own range, a transponder names you.
 */
import { NAVIES } from './components';
import { sqrt } from './dmath';
import { inboundMissiles } from './combat';
import { radiatorFlux } from './physics';
import { clutter, ESM_FACTOR, LIDAR_REF, NEI_SEARCH, shipSignature } from './sensors';
import { V3 } from './vec';
import { Posture, Ship, Track, World } from './world';
import { Hooks } from './combat';

/** What each posture does to radiators and lidar (and the transponder for DARK). */
export const POSTURES: Record<Exclude<Posture, 'custom'>, { radiators: boolean; lidar: boolean; label: string; note: string }> = {
  dark:   { radiators: false, lidar: false, label: 'DARK',   note: 'Radiators in, lidar off, transponder silenced. The heat sink fills.' },
  quiet:  { radiators: true,  lidar: false, label: 'QUIET',  note: 'Radiators out (dimmest edge-on), lidar off.' },
  active: { radiators: true,  lidar: true,  label: 'ACTIVE', note: 'Radiators out, lidar on: ranges contacts, heard far away.' },
  battle: { radiators: false, lidar: true,  label: 'BATTLE', note: 'Radiators in to protect them, lidar on for point defence.' },
};

export const BREAK_MISSILE_TGO = 120; // s: lidar on when a missile is this close
export const BREAK_SINK = 0.9;        // fraction: radiators out when the sink is this full
export const VENT_DONE = 0.3;         // fraction: back to the posture once the sink is down to this

export interface Rules { missile: boolean; sink: boolean; hit: boolean }
export const DEFAULT_RULES: Rules = { missile: true, sink: true, hit: true };

/** Fill v0.4 fields on ships from older saves. */
export function emconDefaults(s: Ship): void {
  if (s.posture === undefined) s.posture = 'quiet';
  if (s.postureBy === undefined) s.postureBy = 'auto';
  if (s.rules === undefined) s.rules = { ...DEFAULT_RULES };
  if (s.broken === undefined) s.broken = {};
  if (s.edgeOn === undefined) s.edgeOn = null;
  if (s.lastStructure === undefined) s.lastStructure = s.structure;
}

/** Set a posture; clears any broken-silence overrides. */
export function setPosture(s: Ship, p: Posture, by: 'auto' | 'player'): void {
  s.posture = p; s.postureBy = by; s.broken = {};
  if (p !== 'custom') { s.radiators = POSTURES[p].radiators; s.lidar = POSTURES[p].lidar && s.design.lidarW > 0; }
  if (p === 'dark' && !s.spoofing) s.transponder = ''; // going dark silences the transponder (it can be switched back on)
}

/** Apply posture and break-silence rules each step. Logs when silence breaks. */
export function emconTick(w: World, s: Ship, log: Hooks['log']): void {
  emconDefaults(s);
  if (s.side === 'N') return;
  const sinkFrac = s.heat / Math.max(1, s.design.sinkJ);
  const brk = (key: 'missile' | 'sink' | 'hit', what: 'lidar' | 'radiators', msg: string) => {
    if (s.broken[key]) return;
    const base = s.posture === 'custom' ? (what === 'lidar' ? s.lidar : s.radiators) : POSTURES[s.posture][what];
    if (base) return; // already emitting that way: nothing to break
    s.broken[key] = w.t;
    if (s.postureBy === 'player') log(s.side as 'B' | 'R', `${s.name} breaks silence: ${msg}`, key === 'sink' ? 'info' : 'event'); // a routine vent does not stop the turn
  };
  if (s.rules.missile && s.design.lidarW > 0) {
    const th = inboundMissiles(w, s)[0];
    if (th && th.tgo < BREAK_MISSILE_TGO) brk('missile', 'lidar', `missile ${th.tgo.toFixed(0)} s out, lidar on`);
  }
  if (s.rules.sink && sinkFrac >= BREAK_SINK && s.radArea > 0) brk('sink', 'radiators', `heat sink ${(sinkFrac * 100).toFixed(0)}% full, radiators out`);
  if (s.rules.hit && s.design.lidarW > 0 && s.structure < s.lastStructure - 1e-9) brk('hit', 'lidar', 'hit, lidar on');
  s.lastStructure = s.structure;
  // the sink vent is temporary: once the sink is low again, return to the posture
  if (s.broken.sink !== undefined && sinkFrac <= VENT_DONE) {
    delete s.broken.sink;
    if (s.postureBy === 'player') log(s.side as 'B' | 'R', `${s.name}: heat sink vented to ${(sinkFrac * 100).toFixed(0)}%, back to ${s.posture.toUpperCase()}`, 'info');
  }
  const pingOver = s.pingUntil !== undefined && s.pingUntil <= w.t;
  if (pingOver) delete s.pingUntil;
  if (s.posture === 'custom') {
    if (pingOver) { s.lidar = s.pingPrev ?? s.lidar; delete s.pingPrev; }
    if (s.broken.missile !== undefined || s.broken.hit !== undefined || (s.pingUntil ?? 0) > w.t) s.lidar = s.design.lidarW > 0;
    if (s.broken.sink !== undefined) s.radiators = true;
    return;
  }
  const P = POSTURES[s.posture];
  s.radiators = P.radiators || s.broken.sink !== undefined;
  s.lidar = s.design.lidarW > 0 && (P.lidar || s.broken.missile !== undefined || s.broken.hit !== undefined || (s.pingUntil ?? 0) > w.t);
}

/** Short label for the plot's data block and the readouts. */
export function postureLabel(s: Ship): string {
  const p = s.posture ?? 'quiet';
  const base = p === 'custom' ? 'CUSTOM' : POSTURES[p].label;
  const b = s.broken ? Object.keys(s.broken) : [];
  return b.length ? `${base} · BROKEN (${b.join(', ')})` : base;
}

/** Idle heat into the sink, W (same expression as the simulation's heat step). */
export function idleHeatW(s: Ship): number {
  return s.design.reactorWe * 0.15 * (s.sub.reactor > 0.3 ? 1 : 0) + (s.crewed ? 2e6 : 2e5);
}

export interface HeatBudget { frac: number; inW: number; outW: number; toFullS: number; toEmptyS: number }

/** Sink fill, and how long until full (radiators in) or empty (radiators out), at idle load. */
export function heatBudget(s: Ship): HeatBudget {
  const inW = idleHeatW(s);
  const outW = s.radArea * 2 * radiatorFlux(s.design.radiatorT);
  const frac = s.heat / Math.max(1, s.design.sinkJ);
  const toFullS = Math.max(0, s.design.sinkJ - s.heat) / inW;
  const toEmptyS = outW > inW ? s.heat / (outW - inW) : Infinity;
  return { frac, inW, outW, toFullS, toEmptyS };
}

/** Signal-to-noise at which a wide-field search detects half the time. */
export const SNR_HALF = 5;

/**
 * Range at which an enemy wide-field search would probably first detect a source of intensity I
 * (W/sr), with the given clutter. Wide-field search is the same for both navies, so no knowledge
 * of the enemy's fit is needed; a cued telescope sees farther, but only once it already holds you.
 */
export function seenAtRange(I: number, k = 1): number {
  return sqrt(I / (NEI_SEARCH * k * SNR_HALF));
}

/**
 * The player's estimate of where a hostile track probably sees ship s: our own signature toward
 * the track's estimated position, with clutter as seen from there. Uses only our own state and our
 * own track, never the enemy's truth.
 */
export function seenAt(w: World, s: Ship, tr: Track): number {
  const from: V3 = tr.p;
  const I = shipSignature(s, from);
  return seenAtRange(I, clutter(from, s.p, w.t));
}

/** Range at which enemy ESM hears our lidar (0 when it is off). */
export function lidarHeardRange(s: Ship): number {
  if (!s.lidar || s.design.lidarW <= 0) return 0;
  return LIDAR_REF * sqrt(sqrt(s.design.lidarW / 1e6)) * ESM_FACTOR;
}

/** Laser waste heat for firing the main laser for `seconds` (J). */
export function laserHeatJ(s: Ship, seconds: number): number {
  let J = 0;
  for (const ws of s.weapons) if (ws.def.kind === 'laser' && ws.def.role === 'main') J += (ws.def.beamW * NAVIES[s.side === 'N' ? 'B' : s.side].tech.laserBeam / ws.def.eff - ws.def.beamW * NAVIES[s.side === 'N' ? 'B' : s.side].tech.laserBeam) * seconds;
  return J;
}

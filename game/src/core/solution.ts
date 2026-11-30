/**
 * v0.5 "Solve the contact": what the player knows about a track's range, and the two things the
 * player can do about it without thrust or a second ship: a lidar ping, or assuming a class and
 * ranging the contact from its brightness. (Triangulation and parallax are handled in the tracker.)
 */
import { DESIGNS, derive, NAVIES } from './components';
import { sqrt } from './dmath';
import { kfAlongCross } from './kalman';
import { Ship, Track, World } from './world';
import { shipSignature } from './sensors';

export type SolutionGrade = 'good' | 'fair' | 'poor';
export interface Solution { range: number; along: number; cross: number; rel: number; grade: SolutionGrade; coast: number; hint: string }

/** Range-error fraction that counts as a firing solution (missiles reach their seeker basket). */
export const GOOD_REL = 0.02;
export const FAIR_REL = 0.1;

/** The player's picture of a track's solution, from their own track only. */
export function solutionOf(w: World, tr: Track, viewer: [number, number]): Solution {
  const from: [number, number] = tr.from ? [tr.from[0], tr.from[1]] : viewer;
  const [along, cross] = kfAlongCross(tr.kf, from);
  const vx = tr.p[0] - viewer[0], vy = tr.p[1] - viewer[1], range = sqrt(vx * vx + vy * vy);
  const fx = tr.p[0] - from[0], fy = tr.p[1] - from[1];
  const rel = along / Math.max(1, sqrt(fx * fx + fy * fy));
  const grade: SolutionGrade = rel <= GOOD_REL ? 'good' : rel <= FAIR_REL ? 'fair' : 'poor';
  const coast = tr.coast ? w.t - tr.last : 0;
  const hint = grade === 'good' ? (coast > 60 ? 'Good, but coasting on prediction: it may have manoeuvred.' : 'Good enough to fire.')
    : tr.seenBy >= 2 ? 'Two lines of sight but a narrow angle: move one ship off the line.'
    : 'Range unknown: ping with lidar (heard), get a second ship looking from another angle, burn across the line of sight, or assume a class.';
  return { range, along, cross, rel, grade, coast, hint };
}

/** Assumed intensity (W/sr) of a class: radiators out (quiet), or dark. */
export function classIntensity(cls: string, side: 'B' | 'R', dark: boolean): number {
  const d = DESIGNS[cls];
  if (!d) return 0;
  const D = derive(d, NAVIES[side].tech);
  return dark ? D.sigCold : D.sigWarm;
}

/**
 * Re-range a track from its brightness, assuming a class (and whether it runs dark).
 * Uninspected: the class's broadside-average brightness, 60% range uncertainty (aspect unknown:
 * radiators seen edge-on are twenty times dimmer). Inspected by telescope (2 min dwell): the
 * imaged aspect and drive state are used, leaving the unknown hull heat: 25%. Moves the estimate
 * along the line of sight; refused when geometry already gives a better range.
 */
export function assumeClass(w: World, side: 'B' | 'R', tr: Track, cls: string, dark: boolean): string {
  if (!w.flags.ao) return 'Only with angles-only tracking';
  if (!tr.from || !tr.flux) return 'No brightness measured on this track (heard only, or not seen yet)';
  const inspected = tr.teleDwell >= 120;
  const sig = inspected ? 0.25 : 0.6;
  if ((tr.rho ?? 1) < sig) return 'Geometry already gives a better range than a class guess';
  const enemy: 'B' | 'R' = side === 'B' ? 'R' : 'B';
  const d = DESIGNS[cls];
  if (!d) return 'Unknown class';
  let I = classIntensity(cls, enemy, dark);
  const truth = w.ships.find((x) => x.id === tr.id && x.alive);
  if (inspected && truth) {
    // the telescope has imaged it: its attitude, radiators and drive are seen; only heat is guessed
    const der = derive(d, NAVIES[enemy].tech);
    const model = { ...truth, design: d, der, radArea: d.radiatorM2, radiators: !dark, heat: 0.3 * d.sinkJ, lastFire: 0 } as Ship;
    I = shipSignature(model, tr.from);
  }
  if (!(I > 0)) return 'Unknown class';
  const r = sqrt(I / tr.flux);
  const k = tr.kf, fx = tr.from[0], fy = tr.from[1];
  const ex = k.x[0] - fx, ey = k.x[1] - fy, re = Math.max(1, sqrt(ex * ex + ey * ey)), ux = ex / re, uy = ey / re;
  k.x[0] = fx + ux * r; k.x[1] = fy + uy * r;
  const P = k.P, old = P[0] * ux * ux + 2 * P[1] * ux * uy + P[5] * uy * uy, want = (sig * r) * (sig * r), dv = want - old;
  P[0] += dv * ux * ux; P[1] += dv * ux * uy; P[4] += dv * ux * uy; P[5] += dv * uy * uy;
  tr.p = [k.x[0], k.x[1], 0];
  tr.rho = sig;
  return 'ok';
}

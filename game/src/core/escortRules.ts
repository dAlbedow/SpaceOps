/** Rules of the tutorial "First Watch": boarding, arrival, and the briefing. */
import { armed } from './damage';
import { dist } from './vec';
import { hypot } from './dmath';
import { World } from './world';

export const BOARD_RANGE = 20e3;      // m: alongside, matching her braking burn
export const BOARD_SPEED = 30;        // m/s relative
export const BOARD_TIME = 15 * 60;    // s alongside to board
export const ESCORT_GUARD = 1e6;      // an armed escort within 1,000 km prevents boarding (coilgun reach)

export function escortObjectives(w: World, addScore: (side: 'B' | 'R', pts: number, why: string) => void, finish: (msg: string) => void): void {
  const fr = w.ships.find((s) => s.id === w.flags.marigold)!;
  const cut = w.ships.find((s) => s.id === w.flags.cutter)!;
  const depot = w.structs.find((s) => s.kind === 'depot')!;
  if (!fr.alive) { addScore('R', 400, 'Marigold lost'); finish('Marigold has been destroyed.'); return; }
  if (fr.side === 'R') { finish('Marigold has been boarded and seized.'); return; }
  // boarding: the cutter alongside, slow, with no armed escort close
  const guard = w.ships.some((s) => s.side === 'B' && armed(s) && dist(s.p, fr.p) < ESCORT_GUARD);
  const rel = hypot(cut.v[0] - fr.v[0], cut.v[1] - fr.v[1]);
  if (cut.alive && cut.sub.crew > 0.3 && dist(cut.p, fr.p) < BOARD_RANGE && rel < BOARD_SPEED && !guard) {
    w.flags.board = (w.flags.board ?? 0) + w.dt;
    if (!w.flags.boardMsg) { w.flags.boardMsg = 1; w.log.push({ t: w.t, side: 'all', msg: 'Marigold: "Cutter alongside, they are cutting into the airlock!"', kind: 'event' }); }
    if (w.flags.board >= BOARD_TIME) {
      fr.side = 'R'; fr.name = 'Marigold (seized)'; fr.transponder = '';
      addScore('R', 600, 'Boarded and seized Marigold');
      w.log.push({ t: w.t, side: 'all', msg: 'Marigold has been boarded and seized', kind: 'kill' });
    }
  } else if ((w.flags.board ?? 0) > 0 && !guard) {
    w.flags.board = (w.flags.board ?? 0) > w.dt * 0.5 ? w.flags.board - w.dt * 0.5 : 0;
  } else if (guard) w.flags.board = 0;
  // inside 3,000 km and slow, depot traffic control takes her in
  if (dist(fr.p, depot.p) < 3e6 && hypot(fr.v[0] - depot.v[0], fr.v[1] - depot.v[1]) < 300) {
    addScore('B', 500, 'Marigold safely at the depot');
    finish('Marigold has docked at the Waypoint depot.');
    return;
  }
  if (w.t >= w.endT) finish('Time is up.');
}

export function escortBriefing(w: World): string {
  return 'Tutorial — First Watch. You command the frigate Halyard, escorting the tanker Marigold (propellant for the L1 depot) on the last 31,000 km of her run. ' +
    'Meridian cutters have been boarding freighters on this lane. Keep Marigold safe until she docks, about eight hours from now. ' +
    'An armed escort within 1,000 km makes boarding impossible; a cutter alongside her for fifteen minutes takes her. ' +
    'Strict rules of engagement: you may only fire on contacts identified Hostile. Marigold is a neutral: do not hit her.';
}

// Checks the TypeScript physics against the Python M0 prototype's exported vectors.
import vec from '../../proto/vectors/m0_core.json';
import * as P from '../src/core/physics';
import { V3 } from '../src/core/vec';
import { cases, close, closeArr, ok, test } from './harness';
export const __cases = cases;

type C = { fn: string; args: any[]; out: any };
const all = (vec as { cases: C[] }).cases;
const R = 1e-12;
const runners: Record<string, (a: any[]) => number | number[] | boolean> = {
  delta_v: (a) => P.deltaV(a[0], a[1], a[2]),
  final_mass: (a) => P.finalMass(a[0], a[1], a[2]),
  jet_power: (a) => P.jetPower(a[0], a[1]),
  flip_and_burn: (a) => P.flipAndBurn(a[0], a[1]),
  lateral_displacement: (a) => P.lateralDisplacement(a[0], a[1]),
  closest_approach: (a) => P.closestApproach(a[0] as V3, a[1] as V3),
  burn_fixed_direction: (a) => { const [p, v, m] = P.burnFixedDirection(a[0], a[1], a[2], a[3], a[4], a[5], a[6]); return [...p, ...v, m]; },
  solve_kepler: (a) => P.solveKepler(a[0], a[1]),
  kepler_state: (a) => { const [p, v] = P.keplerState({ a: a[0], e: a[1], inc: a[2], raan: a[3], argp: a[4], M0: a[5], gm: a[6] }, a[7]); return [...p, ...v]; },
  kepler_period: (a) => P.keplerPeriod(a[0], a[1]),
  segment_blocked_by_sphere: (a) => P.segmentBlocked(a[0], a[1], a[2], a[3]),
  angular_radius: (a) => P.angularRadius(a[0], a[1]),
  ir_intensity: (a) => P.irIntensity(a[0], a[1], a[2]),
  plume_intensity: (a) => P.plumeIntensity(a[0]),
  radar_snr: (a) => P.radarSnr(a[0], a[1], a[2], a[3], a[4]),
  passive_snr: (a) => P.passiveSnr(a[0], a[1], a[2]),
  detection_probability: (a) => P.detectionProbability(a[0], a[1]),
  light_delay_linear: (a) => P.lightDelay(a[0], a[3], (t) => [a[1][0] + a[2][0] * t, a[1][1] + a[2][1] * t, a[1][2] + a[2][2] * t]),
  hit_probability: (a) => P.hitProbability(a[0], a[1]),
  independent_leak_probability: (a) => P.independentLeakProbability(a[0], a[1], a[2]),
  radiator_flux: (a) => P.radiatorFlux(a[0], a[1]),
  equilibrium_temperature: (a) => P.equilibriumTemperature(a[0], a[1], a[2]),
  rk4_orbit: (a) => { const [p, v] = P.rk4TwoBody([a[0], 0, 0], [0, a[1], 0], a[2], a[3], a[4]); return [...p, ...v]; },
};
const tol: Record<string, [number, number]> = {
  detection_probability: [1e-12, 1e-14],
  rk4_orbit: [1e-9, 1e-3],
  kepler_state: [1e-11, 1e-6],
  burn_fixed_direction: [1e-11, 1e-9],
  closest_approach: [1e-12, 1e-9],
};

test('every M0 vector has a TypeScript runner', () => {
  for (const c of all) ok(c.fn === 'volley_leak_mc_reference' || runners[c.fn], `no runner for ${c.fn}`);
});

for (const [i, c] of all.entries()) {
  if (c.fn === 'volley_leak_mc_reference') continue;
  test(`M0 vector ${i}: ${c.fn}`, () => {
    const got = runners[c.fn](c.args);
    const [rel, abs] = tol[c.fn] ?? [R, 0];
    if (typeof c.out === 'boolean') ok(got === c.out, `${c.fn}: ${got} != ${c.out}`);
    else if (Array.isArray(c.out)) closeArr(got as number[], c.out, rel, abs, c.fn);
    else close(got as number, c.out, rel, abs, c.fn);
  });
}

test('salvo leak model reproduces 58/24/7% (and M0 Monte Carlo) within noise', () => {
  const ref = all.find((c) => c.fn === 'volley_leak_mc_reference')!.out as Record<string, number>;
  const published: Record<string, number> = { '3': 0.58, '4': 0.24, '5': 0.07 };
  for (const k of ['3', '4', '5']) {
    const r = P.volleyLeakMC(6, 0.34, Number(k), 6, P.COORDINATION, 20000, 7);
    close(r.pAny, ref[k], 0, 0.015, `vs M0 k=${k}`);
    close(r.pAny, published[k], 0, 0.02, `vs published k=${k}`);
  }
});

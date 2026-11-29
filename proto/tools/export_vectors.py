"""Export physics test vectors from the Python M0 prototype for the TypeScript core.

Run from proto/:  python tools/export_vectors.py
Writes proto/vectors/m0_core.json. Each case: function name, inputs, expected output.
"""
import json, os, sys
import numpy as np
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from spaceops import dynamics as d, orbits as o, sensing as s, salvo as sv, thermal as th
from spaceops.constants import GM_EARTH, GM_MOON, R_EARTH, R_MOON

def L(v):
    return [float(x) for x in np.asarray(v).ravel()]

cases = []
def add(fn, args, out):
    cases.append({"fn": fn, "args": args, "out": out})

for ve, m0, m1 in [(4400.0, 1000.0, 400.0), (9000.0, 5e5, 4e5), (5e5, 2e6, 1.5e6)]:
    add("delta_v", [ve, m0, m1], d.delta_v(ve, m0, m1))
for ve, m0, dv in [(4400.0, 1000.0, 2000.0), (9000.0, 5e5, 1500.0)]:
    add("final_mass", [ve, m0, dv], d.final_mass(ve, m0, dv))
for F, ve in [(1e5, 9000.0), (2e3, 5e5)]:
    add("jet_power", [F, ve], d.jet_power(F, ve))
for dist, a in [(3.84e8, 0.098), (1e6, 9.8)]:
    add("flip_and_burn", [dist, a], list(d.flip_and_burn(dist, a)))
add("lateral_displacement", [19.6, 30.0], d.lateral_displacement(19.6, 30.0))
for rp, rv in [([1e6, 2e5, 0], [-3e3, 0, 0]), ([5e5, -5e5, 1e4], [100, 200, 0]), ([1, 2, 3], [0, 0, 0])]:
    add("closest_approach", [rp, rv], list(d.closest_approach(np.array(rp, float), np.array(rv, float))))
pos, vel, m = d.burn_fixed_direction(np.zeros(3), np.array([10.0, 0, 0]), 1000.0, 2e4, 4400.0, np.array([0, 1.0, 0]), 60.0)
add("burn_fixed_direction", [[0, 0, 0], [10, 0, 0], 1000.0, 2e4, 4400.0, [0, 1, 0], 60.0], L(pos) + L(vel) + [m])

for M, e in [(0.3, 0.0), (1.0, 0.1), (2.5, 0.7), (5.9, 0.95)]:
    add("solve_kepler", [M, e], o.solve_kepler(M, e))
for a, e, inc, raan, argp, M0, t in [(4.2164e7, 0.0, 0.0, 0.0, 0.0, 0.5, 3600.0),
                                     (3.844e8, 0.0549, 0.0, 0.3, 1.0, 0.2, 86400.0 * 3),
                                     (2.4e7, 0.6, 0.0, 0.0, 2.0, 0.0, 5000.0)]:
    k = o.KeplerOrbit(a=a, e=e, inc=inc, raan=raan, argp=argp, M0=M0, gm=GM_EARTH)
    p, v = k.state_local(t)
    add("kepler_state", [a, e, inc, raan, argp, M0, GM_EARTH, t], L(p) + L(v))
add("kepler_period", [3.844e8, GM_EARTH + GM_MOON], o.kepler_period(3.844e8, GM_EARTH + GM_MOON))
for p1, p2 in [([-1e7, 1e5, 0], [1e7, 1e5, 0]), ([-1e7, 7e6, 0], [1e7, 7e6, 0]), ([1e7, 0, 0], [2e7, 0, 0])]:
    add("segment_blocked_by_sphere", [p1, p2, [0, 0, 0], R_EARTH],
        bool(o.segment_blocked_by_sphere(np.array(p1, float), np.array(p2, float), np.zeros(3), R_EARTH)))
add("angular_radius", [3.844e8, R_MOON], o.angular_radius(3.844e8, R_MOON))

for T, A in [(300.0, 100.0), (900.0, 2000.0)]:
    add("ir_intensity", [T, A, 0.9], s.ir_intensity(T, A, 0.9))
add("plume_intensity", [1e9], s.plume_intensity(1e9))
add("radar_snr", [1e5, 1e5, 0.03, 10.0, 1e6], s.radar_snr(1e5, 1e5, 0.03, 10.0, 1e6))
add("passive_snr", [1e4, 1e7, 1e-15], s.passive_snr(1e4, 1e7, 1e-15))
for snr in [3.0, 5.0, 8.0]:
    add("detection_probability", [snr, 5.0], s.detection_probability(snr, 5.0))
for obs, vel in [([0, 0, 0], [3e4, 0, 0]), ([1e8, 0, 0], [0, 1e3, 0])]:
    x0 = np.array([3.844e8, 0, 0])
    vv = np.array(vel, float)
    add("light_delay_linear", [obs, L(x0), vel, 100.0],
        s.light_delay(np.array(obs, float), 100.0, lambda t: x0 + vv * t))

for ms, lr in [(5.0, 3.0), (20.0, 10.0)]:
    add("hit_probability", [ms, lr], sv.hit_probability(ms, lr))
for k in (3, 4, 5):
    add("independent_leak_probability", [6, 0.34, k], sv.independent_leak_probability(6, 0.34, k))

for T, A in [(600.0, 1.0), (1000.0, 1.0)]:
    add("radiator_flux", [T, 0.9], th.radiator_flux(T, 0.9))
add("equilibrium_temperature", [1e7, 5000.0, 0.9], th.equilibrium_temperature(1e7, 5000.0, 0.9))

# integrator: circular LEO, RK4 dt=10 s for one period, two-body gravity
r = R_EARTH + 4e5
v = np.sqrt(GM_EARTH / r)
b = d.Body(np.array([r, 0, 0]), np.array([0, v, 0]), 1000.0, 0.0, 0.0, 1.0)
P = o.kepler_period(r, GM_EARTH)
b2 = d.propagate(b, P, 10.0, gravity=d.point_mass_gravity(GM_EARTH))
add("rk4_orbit", [r, v, GM_EARTH, P, 10.0], L(b2.pos) + L(b2.vel))

# salvo Monte Carlo reference figures (statistical targets, not exact)
mc = {}
for k in (3, 4, 5):
    mc[str(k)] = sv.volley_leak_mc(6, 0.34, k, trials=20000, seed=1).p_any_leak
add("volley_leak_mc_reference", [6, 0.34, sv.COORDINATION], mc)

out = os.path.join(os.path.dirname(__file__), "..", "vectors", "m0_core.json")
with open(out, "w") as f:
    json.dump({"source": "proto/spaceops (Python M0)", "units": "SI", "cases": cases}, f, indent=1)
print(len(cases), "cases ->", os.path.normpath(out))

# Progress

STATUS: M0 Python prototype done (82 tests pass); v0.2 TypeScript game playable (branch v0.2-typescript)

## Milestone M0: Python prototype

Scope and gate are in the implementation plan, section 10. Decisions are in the design document, section 15.

- [x] Units, 3D dynamics, burns, rocket equation
- [x] Power and heat, radiators, heat sinks
- [x] Signatures, detection, light delay, tracking filter
- [x] EMCON states and cold-run clock
- [x] Missiles, point defense, salvo Monte Carlo (validate 58 / 24 / 7 percent leak figures)
- [x] Orbits, line-of-sight blocking, eclipse
- [x] Two-ship duel scenario and plots
- [x] Closed-form tests and exported test vectors

## v0.2: TypeScript game (`game/`)

Decisions (28 Nov 2026, recorded in the project's decisions doc): TypeScript for everything; Python M0
stays as the physics oracle (`proto/tools/export_vectors.py` -> `proto/vectors/m0_core.json`); 3-D maths,
planar scenarios; renamed blocs (Atlantic Federation, Meridian Commonwealth); first scenario
Lagrange Watch (cislunar); branch + pull request workflow.

Done: deterministic maths and RNG; M0 physics port (all 46 vectors match); salvo leak model
(58/24/7%); Earth-Moon theatre with Lagrange points; component ship designer; facing, zones,
layered armour, subsystems; IR sensors with clutter, occultation, light delay, telescopes,
lidar/ESM, strict identification; diffraction lasers with an ablation threshold, coilguns, kinetic
missiles with seekers and decoys, point defence; two-drive pilot with continuous-thrust and Lambert
transfers; doctrine AI with time-on-target strikes; three hidden plans; save/load/replay;
side-bar interface (Ship, Plan, Fleet, Contacts, Salvo, Design, Objectives), worker simulation.

v0.2.1 (29 Nov 2026): mass-driver launches use an escape-speed first guess and clear the Moon;
terrain avoidance ignores a launch from the surface; missiles pace their cruise speed to a planned
time on target; the screen plan fields two more Kestrels, concentrates on one ship and only closes
once the defenders are hurt (or for a final assault from H+38); maneuver nodes on the map with
prograde and normal drag handles, a post-burn path and closest approach to the selected contact;
tracks use the M0 constant-velocity Kalman filter (passive sensors measure angles only, so a lone
sensor cannot range a target and two at different bearings triangulate), drawn as error ellipses.

Balance (9 AI-vs-AI games, seeds 1-3): Meridian 5, Atlantic 4 (screen 1-2, shadow 2-1, mimic 2-1
for Meridian-Atlantic).

Open issues: lasers dominate slow missiles at short range (balance depends on retarget time and
decoys); Design edits apply to the next game only; long fusion burns at a node are previewed as
impulsive.

Next: operational layer (D19), more navies and scenarios, wider tournaments, multiplayer (WEGO).

## Session log

- 2026-11-28: v0.2 TypeScript build (scaffold, core, UI, tests) on branch v0.2-typescript.
- 2026-11-29: v0.2.1 (Moon-safe mass driver, time-on-target pacing, screen balance, map nodes, Kalman tracks).

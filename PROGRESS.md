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

Balance (9 AI-vs-AI games, seeds 1-3): screen plan favours the Atlantic Federation (3-0),
shadow and mimic favour Meridian (4 wins, 1 draw, 1 loss). Overall roughly even.

Open issues: mass-driver drones sometimes hit the Moon; lasers dominate slow missiles at
short range (balance depends on retarget time and decoys); track fusion is a noisy error model,
not a Kalman filter; no maneuver-node drag handles on the map yet; Design edits apply to the next
game only.

Next: drag-handle maneuver nodes, operational layer (D19), more navies and scenarios, Kalman
tracking from M0, wider tournaments.

## Session log

- 2026-11-28: v0.2 TypeScript build (scaffold, core, UI, tests) on branch v0.2-typescript.

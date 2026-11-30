# Progress

STATUS: M0 Python prototype done (82 tests pass); v0.3 TypeScript game playable (branch v0.2-typescript)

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

v0.3 (29 Nov 2026), more hands-on play in the vein of Aurora 4X and Children of a Dead Earth:
- Turn-based time: +30 s / +5 min / +1 h / +6 h / +1 day run until the time is up or an interrupt
  fires (new contact, missile launch, own ship hit, arrival or burn complete, kills/ROE/events), each
  switchable in the Game window; Enter repeats the last turn. Continuous speeds remain.
- Manual fire control (Fire tab): per-weapon modes (auto, manual target, point defence self, point
  defence area 300 km, hold), target assignment, auto-decoy toggle, and time-on-target strikes across
  several ships with a leak forecast.
- Engagement planner (Plan tab): for intercept times from 30 min to 24 h, delta-v against the
  drive's budget, passing speed, time each side spends inside the other's useful laser range, and
  coilgun hit chance from the dodge cone; fast pass or standoff; commit as an order.
- Tutorial scenario "First Watch" (10 h): frigate Halyard escorts the tanker Marigold into L1
  against a boarding cutter and mass-driver drones, with a nine-step guide. Crisis ROE: an inspected
  warship is only Hostile once it acts (kick burn, fire, or closing on a neutral dark).

Balance after v0.3 (9 AI-vs-AI games): Atlantic 6, Meridian 3 (screen 1-2, shadow 2-1, mimic 0-3
for Meridian-Atlantic): the mimic plan lost its edge and needs another pass.

v0.3.1 (29 Nov 2026), feel and flow:
- The plot is a combat information center: phosphor palette, NTDS-style symbols (friendly circle,
  hostile diamond, unknown and suspect squares), two-line data blocks with range, closing speed and
  track quality (decluttered), range rings and a bearing scale with a sensor sweep around the selected
  ship, the Moon's occultation cone, a condition indicator (green, yellow, red), cursor bearing and
  range, scanlines and vignette.
- Threats tab replaces Contacts: contacts grouped (inbound missiles by target ship, hostile, suspect
  and unknown, neutral, decoys), each card with closing speed, closest approach to the nearest ship we
  protect, track quality and one-click actions (telescope, engage, intercept, center). The selected
  contact or ship also shows as a card on the plot.
- Engage tab replaces the Fire tab: pick shooters, set missile counts with − and +, arrive as soon as
  possible or later, live leak forecast, one FIRE button (a second click is needed to break the ROE),
  assign or release guns and beams, and a short posture block (point defence self/area/off, main guns
  auto/hold, ROE, decoys); per-weapon detail is folded away.
- Less tedium: ▶▶ Next (N) runs until something happens; right-click menus on contacts (engage,
  intercept, close to 500 km, telescope), own ships (plan, doctrine, evade, decoy, run cold) and empty
  space (move here on fusion or kick); hotkeys T, E, I; routine log lines hidden by default.

Next: mimic-plan balance, operational layer (D19), more navies and scenarios, multiplayer (WEGO).

## Session log

- 2026-11-28: v0.2 TypeScript build (scaffold, core, UI, tests) on branch v0.2-typescript.
- 2026-11-29: v0.2.1 (Moon-safe mass driver, time-on-target pacing, screen balance, map nodes, Kalman tracks).
- 2026-11-29: v0.3 (turn-based time with interrupts, manual fire control, engagement planner, First Watch tutorial).

## v0.4 Silent running (done, branch v0.4-silent-running)
- 2026-11-30: plan written (roadmap doc, tab "v0.4 build plan": https://claude.ai/artifact/YPke8diK6ugeLPwprUcpGB).
  Scope: emission postures (DARK/QUIET/ACTIVE) with break-silence rules, heat budget readout and planner heat cost,
  seen-at range arcs from own tracks only, edge-on attitude hold while coasting, AI on postures, stretch: unresolved groups.
  Gate: Atlantic wins Lagrange Watch >= 1 of 3 seeds without emitting; tests, determinism and browser pass clean.
- Decisions: DARK warns (does not forbid) before a kick burn; break rules on by default; unresolved groups off by default.
- Repo moved to dAlbedow/SpaceOps; remote updated.
- 2026-11-30: built. core/emcon.ts: postures DARK / QUIET / ACTIVE / BATTLE (+ CUSTOM for manual toggles), break rules
  (missile < 120 s or hit: lidar on, persists until the posture is set again; sink >= 90%: radiators out until 30%, then
  back), heatBudget, seenAtRange / seenAt (own signature toward own track, wide-field search at SNR 5), lidarHeardRange,
  laserHeatJ. Edge-on hold in faceDir. Doctrine AI sets postures (rules: sink only) instead of raw toggles.
  Unresolved groups in sensorsTick behind w.flags.unresolved (off). UI: EMCON panel, keys D/Q/A/G, Fleet 'all ships',
  posture letter in data blocks, seen-at arcs, ESM ring, planner Heat column, DARK kick-burn warning. 88 tests.
- Added BATTLE (radiators in, lidar on) beyond the plan: it is what doctrine already did under missile attack.
- Tournament (AI both sides) unchanged: B 6, R 3.
- Gate (tools/silent.ts, Atlantic never lights lidar or transponder): QUIET wins 6 of 9 (screen 3/3, mimic 3/3,
  shadow 0/3); DARK the same. Gate met. Silence loses to the shadow raid: emitting is now a real decision.
- Next: v0.5 Solve the contact (roadmap tab). Open: a UI switch for unresolved groups; mimic balance (v0.8).

## v0.5 Solve the contact (done, branch v0.5-solve-the-contact)
- 2026-11-30: angles-only passive tracking (world flag `ao`, on for new games; "Classic sensors" in New game keeps v0.4,
  verified byte-identical by a state hash after 8 h of seed 3). Bearings are scalar Kalman updates that may not move
  the estimate along the line of sight (otherwise the velocity prior drags it toward the observer). New tracks guess
  range from brightness (I_REF_SHIP 3 MW/sr: dark ships look far). Range only from geometry (sensors.ts rangeGeometry):
  triangulation, parallax from the anchor observer's thrust displacement (Ship.tdp/tdv), lidar; applied as a range
  measurement of that quality, with a floor so the filter never claims more. Tracks coast on prediction when unseen.
  Missile tracks keep the classic model (point defence untouched).
- Player tools: 'ping' (lidar for one look, heard), 'assume' (class brightness; aspect-aware after telescope inspection
  +-25%, else +-60%), solution grade good/fair/poor (2% / 10%) with a hint, on cards, data blocks (S:G / S:P +-60%,
  CST = coasting) and in Engage (poor solution needs a second click to fire). Keys: L ping; Design tab moved to X.
- Tutorial: Halyard starts QUIET under player control (ao only); new step "Solve its range". Outcomes unchanged
  (doctrine 4/4 docks, passive 4/4 boarded).
- Checks: 102 tests. Gate test: on a poor solution 0 of 4 seekers ever find the target, on a good one 3+ lock.
  AI tournament with ao: B 7, R 2 (classic 6/3). v0.4 silent gate under ao: still 6/9 (triangulation suffices).
- Found, not changed: in a clean 1-on-1 the good-solution missiles lock but miss in the terminal phase (closing speed
  low after a long coast). Worth a look in v0.6/v0.8 balance.
- Next: v0.6 Deception (decoy drones with fake signatures, transponder spoofing, ESM intercepts).

## v0.6 Weapons and task forces (done, branch v0.6-weapons-taskforce)
- 2026-11-30: Engage tab "Weapons data" for every weapon of the selected ship, from the simulation's own physics:
  lasers (beam, waste heat, spot radius, useful reach, burn time per enemy missile type, and vs the selected contact:
  intensity, ablation check, armour burn-through by zone), coilguns (slug energy, flight time, dodge cone vs the
  contact's class), flak (kill odds by closing speed), missiles (stages, flight times, warhead, seeker, decoys, shield).
  Remembers open/closed. Designer can change missile type and cells; database lists seekers and kill vehicles.
- Missile variants (components.ts MissileSpec): Glaive two-stage (bus drops at the sprint; 120 kg kill vehicle keeps
  2.5 km/s for proportional navigation), Pike imaging-IR (ignores decoys inside 500 km, 5 deg field), Harrier
  semi-active lidar (needs a friendly lidar on the target; ignores IR decoys), Wisp decoy missile (no warhead, plume
  like a Lance). Lance and Sparrow unchanged (state hash identical in both sensor modes).
  Duel tests: crossing target Lance 0/4 hits vs Glaive 4/4; through decoys Lance 0 vs Pike 1; Harrier 0 locks dark,
  4/4 illuminated; Wisp tracked as missiles, no damage. Root cause of Lance terminal misses: it spends its reserve on
  the sprint and reaches the last minute with ~530 m/s, short of the ~1,300 m/s needed to correct a 40 km drift.
- Scenario "Trojan Gate" (newTaskForce): Atlantic TF Halberd (3 Constellation incl. Resolute with Glaives, 4 Halyard
  with Pike/Lance/Wisp, 2 Watchman) vs Meridian TF Monsoon (3 Ridgeback incl. Kaiping with Harriers, 2 Kestrel plus a
  random third Kestrel or fourth Ridgeback, 6 Motes) converging on the no-strike Trojan Relay at L4. Role 'converge';
  both sides use coordinated fire control here. 36 h; hourly relay control (15), end hold (200), kills by value.
  Headless seeds 1-6: Atlantic 3, Meridian 2, draw 1 (the random fourth Meridian ship decides much of it).
  `node scripts/test.mjs --only tournament-tf` (seeds 2, 3: one win each). Map opens centred on L4.
- Notes: the transfer autopilot brakes hard from a 1.2 km/s start (setup fitted to it, not changed). Lance terminal
  behaviour deliberately left as is (balance); a Lance fix would be a v0.8 balance item.
- Next: v0.6 Deception from the roadmap (decoy drones with fake signatures, transponder spoofing, ESM intercepts).

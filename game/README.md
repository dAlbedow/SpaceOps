# SpaceOps v0.3 (TypeScript)

Hard sci-fi task-force command in cislunar space, the 2250s. Scenarios: **First Watch** (tutorial:
escort a tanker into L1 against a boarding cutter) and **Lagrange Watch** (hold the L1 propellant
depot for 48 hours against a Meridian Commonwealth force with a hidden plan). Time is turn-based
with interrupts; weapons can be run by hand; an engagement planner prices every intercept.

```
npm install
npm test           # unit, physics-vector and determinism tests (fast)
npm run tournament # AI-vs-AI balance runs across the three hidden plans (slow, ~5 min)
npm run build      # dist/spaceops.html: one self-contained page
```

## Layout

- `src/core/` — the simulation, no DOM. Deterministic: `dmath.ts` replaces engine-dependent
  `Math` functions, `rng.ts` is a seeded integer RNG, and all state is plain JSON (save, load,
  replay = seed + logged orders).
  - `physics.ts` M0 closed forms (checked against `proto/vectors/m0_core.json` from the Python prototype)
  - `bodies.ts` Earth, Moon on rails, gravity with the indirect term, Lagrange points
  - `components.ts` component catalogue, ship designer (`derive`), navies (renamed blocs), classes
  - `sensors.ts` IR detection, clutter, occultation, light delay, telescopes, lidar/ESM, ID rules
  - `combat.ts` lasers, coilguns, missiles (ZEM/PN, seekers, decoys), point defence
  - `damage.ts` zones by facing, layered armour, subsystems
  - `pilot.ts` attitude, two drives, transfers (continuous-thrust and Lambert), terrain avoidance
  - `lambert.ts` Lambert problem solved by shooting in the Earth–Moon field
  - `ai.ts` doctrine autopilots, time-on-target fire control, mass driver
  - `scenario.ts` Lagrange Watch, the three hidden plans, the First Watch tutorial, briefing, replay
  - `escortRules.ts` tutorial rules (boarding, docking); `engage.ts` engagement planner; `kalman.ts` track filter
- `src/ui/` — interface; the simulation runs in a Web Worker (`engine.ts`, `host.ts`).
- `test/` — tests (plain functions, own harness, bundled with esbuild).
- `tools/` — headless runners used for balancing (`tourney.ts`, `run.ts`).

Values are illustrative. No nuclear weapons, no debris, limited war, strict identification rules.

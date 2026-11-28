# Street opening (simulated lens view)

The first seconds of the demo video: street footage with lens frames and captions over it, made through the helper.

## Trigger

The operator or an agent runs `sim.mjs take` on a timeline, then `sim.mjs render` over a street clip. The clip path comes from `--clip` or `AOH_CLIP`. Without a clip, the render runs on black.

## Screen

Lens frames (576 x 288, scaled 2x) placed over the clip. The frames come from the simulator, not from a mock-up.

## Evidence

- None yet for a rendered opening. No street clip is kept in the repo.
- Helper unit tests: `.claude/skills/verify/helpers/opening.test.mjs` and `.claude/skills/verify/helpers/sim.test.mjs`.
- Frame check for the helper: `evidence/verify-helper-skeleton-card.png`.

## How to check

- Take `SIM.lock`, then run `sim.mjs take <timeline.json> <outDir> --owner "<who> <job>"` against a paired lens with one pending card.
- Run `sim.mjs render <takeDir> <out.mp4> --clip <file>`. No private path may enter a public file.
- Run `node --test .claude/skills/verify/helpers/sim.test.mjs .claude/skills/verify/helpers/opening.test.mjs`.
- Shadow timers do not fire in the simulator, so a take must read frames, not wait for a timer.

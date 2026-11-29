# Backend to lens

The boundary between the backend and the lens app: `GET /api/lens` (long poll, optional device token), `POST /api/requests/:id/decision`, and the pairing call. The lens draws what the backend sends and sends back only taps, holds and why calls.

## Trigger

A change in the backend (a new request, a decision, a restart) while the lens is open. Or a simulator input on the lens (`click`, `down`, `context_menu`).

## Screen

The lens screens, each named by its code. Lens copy is checked as unit tests on the lens copy:

- L0 idle: unit test on the lens copy, `app/test/lensCopy.test.ts`: `L0 banner reads VIDI test data`
- L8 heard, not acted: unit test on the lens copy, `app/test/resultScreens.test.ts`: `L8 heard words that are not a command: a fixed line, the card help stays, the card stays`. The status line reads `Heard something. Say hold or tap.` and never shows the words heard; the card help line stays.
- L6 refused: unit tests on the lens copy, `app/test/resultScreens.test.ts`, named `L6 <CODE> ...`.
- L10 not paired: unit test on the lens copy, `app/test/screens.test.ts`: `L10 not paired: the lens shows how to pair and draws no card`
- L11 backend down: unit test on the lens copy, `app/test/screens.test.ts`: `L11 backend down: no stale request stays on the screen`
- L11 reads only `Cannot reach the backend.`, also after a decision got its answer: `app/test/lensLoop.test.ts`: `lens read lost after a decision does not say nothing was decided`
- approve failed names the request: `app/test/screens.test.ts`: `approve failed screen names the request id`; the backend sets it only while the request is still pending with no live grant: `backend/test/approveFailedSignal.test.ts`: `failed duplicate approve does not show not approved while a grant is live`

## Evidence

- `evidence/lens-idle.png` (L0 from the live backend) and `evidence/lens-idle-and-menu/l0-banner.png` (L0 banner).
- `evidence/live/lens-unpaired.png` (L10 from the live backend).
- `evidence/lens-live-update.png` (the long poll moves the lens with no reload).
- `evidence/lens-tap/l1-before-tap.png`, `evidence/lens-tap/l3-after-tap.png`, `evidence/lens-tap/long-press-menu.png`, `evidence/lens-tap/after-hold.png` (decision calls, stand-in).
- `evidence/grant-and-consume/lens-unreachable-at-tap-3.png` and `evidence/grant-and-consume/lens-stale-after-restart.png`: two open faults at this boundary.
- App test: `app/test/input.test.ts`: `S4-07 the real route accepts the lens hold call`
- Backend test: `backend/test/lensRoutes.test.ts`: `S4-03 a lens approve commits at once and the grant answers 200`
- Backend test: `backend/test/lensRoutes.test.ts`: `§8 auth GET /api/lens with no token or an unknown token answers 200 {paired: false, version} only`

## How to check

- Launch the backend and the lens app. Frame before, act, frame after (`sim.mjs shot`).
- To see L11, stop the backend and take a frame: `Cannot reach the backend.` Start it again and the card returns.
- Input goes through `sim.mjs input`, which calls `POST /api/input` on the simulator. It never goes through the input bridge.
- Run `node --test 'backend/test/**/*.test.ts'` and `node --test 'app/test/**/*.test.ts'`.

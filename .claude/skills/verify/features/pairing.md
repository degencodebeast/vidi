# Pair the lens

The approver gets a six-digit code from the bot and enters it once on the phone page. The page stores a device token; every lens call then sends `X-Device-Token`. The first pairing locks every later one.

## Trigger

The lens shows `Not paired.` The phone page shows `Pairing code from the bot (send /pair in a private chat)`, an input and a `Pair` button. The approver sends `/pair` to the bot in a private chat, reads the code, types it, and presses Pair.

- A code lives 10 minutes. A `/pair` in the group is ignored.
- A wrong code: `401 BAD_PAIR_CODE`, one `refusals.log` line. After 5 wrong codes the code stops working; a new `/pair` gives a new code.
- A second device: `403 PAIR_LOCKED` (`pair-locked.md`).
- A `?code=<6 digits>` in the page address is tried once, then leaves the address bar.

## Screen

Before: `Not paired.` on the lens. After: `0 pending.` (or the queue). The phone page reads `Paired. Check the glasses display. Test data only.`

## Evidence

- `evidence/live/lens-unpaired.png` then `evidence/live/lens-paired.png`.
- `evidence/pair-and-request/lens-unpaired.png` then `evidence/pair-and-request/lens-paired.png`.
- `evidence/pairing-phone/unpaired-no-card.png` and `evidence/pairing-phone/paired-card.png` (stand-in backend).
- Backend test: `backend/test/pairing.test.ts`: `§8 pairing: POST /api/pair returns the device token once and then PAIR_LOCKED without a token`
- Backend test: `backend/test/pairing.test.ts`: `§9 BAD_PAIR_CODE: POST /api/pair with a wrong code answers 401 and the refusal body`

## How to check

- Start from a fresh data folder (Launch), so no device is paired.
- Frame before: `sim.mjs shot <run>/unpaired.png --owner ...` shows `Not paired.`
- The operator sends `/pair` and types the code into the simulator phone page.
- Frame after: the lens shows `0 pending.` (or the queue).
- `backend.log`: `"kind":"pair_code"`, with no code in the line.
- Proved live through `?code=` only (SKILL.md, Drive). Typing into the form inside the simulator window is not proved.
- `GET /api/lens` without a token always answers `paired: false`, even after pairing. Read the lens frame, not a bare curl.
- A stored token that the backend does not know (a new data folder) reads as unpaired, and the page offers code entry again.
- The simulator keeps local storage between launches. A token from an older data folder is unknown to a fresh backend, so pairing runs again.

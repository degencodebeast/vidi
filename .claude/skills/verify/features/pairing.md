# Pair the lens

The approver gets a six-digit code from the bot and enters it once on the phone page. The page stores a device token; every lens call then sends `X-Device-Token`. The first pairing locks every later one.

## Sub-features

- `/pair` in a private chat with the bot gives a code that lives 10 minutes. A `/pair` in the group is ignored.
- A wrong code: `401 BAD_PAIR_CODE`, one `refusals.log` line. After 5 wrong codes the code stops working; a new `/pair` gives a new code.
- A second device: `403 PAIR_LOCKED`.
- A `?code=<6 digits>` in the page address is tried once, then leaves the address bar.

## How to get to it (user POV)

The lens shows `Not paired.` The phone page shows `Pairing code from the bot (send /pair in a private chat)`, an input and a `Pair` button. The approver sends `/pair` to the bot, reads the code, types it, and presses Pair.

## Driving it with the simulator

- Start from a fresh data folder (Launch), so no device is paired.
- Frame before: `sim.mjs shot <run>/unpaired.png --owner ...` shows `Not paired.`
- The operator sends `/pair` and types the code into the simulator phone page.
- Frame after: the lens shows `0 pending.` (or the queue). The phone page reads `Paired. Check the glasses display. Test data only.`
- `backend.log`: `"kind":"pair_code"`, with no code in the line.

## Gotchas

- Proved live through `?code=` only (SKILL.md, Drive). Whether the operator can type into the form inside the simulator window is not proved.

- `GET /api/lens` without a token always answers `paired: false`, even after pairing. Read the lens frame, not a bare curl.
- A stored token that the backend does not know (a new data folder) reads as unpaired, and the page offers code entry again.
- The simulator keeps local storage between launches. A token from an older data folder is unknown to a fresh backend, so pairing runs again.

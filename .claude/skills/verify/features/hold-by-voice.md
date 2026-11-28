# Hold by voice

The approver says "hold" or "hold payment" on a card screen. The glasses mic sends a 2-second clip; the backend hears it and holds the request. Voice can hold but never approve.

## Trigger

A machine-voice clip "hold payment" (test data) plays from the speakers into the built-in microphone while a card screen is up. The simulator runs with `--aid coreaudio:BuiltInMicrophoneDevice`.

## Screen

Before: L1 for #1 (`7,800 USDC to Test Vendor A`, `1 of 2`). After: `HELD <time>`, `7,800 USDC to Test Vendor A`, and the status line `Heard: Hold payment. (<ms> ms)`.

## Evidence

- `evidence/voice/lens-before-hold.png`, then `evidence/voice/lens-held-by-voice.png`. The delay is for this machine-voice clip only; no speed claim.
- Backend test: `backend/test/voiceRoute.test.ts`: `S4-13 a voice hold on a pending request holds it, sets heard and the lens shows held from voice`
- Backend test: `backend/test/voiceRoute.test.ts`: `TC50 a voice "hold payment" holds like "hold"`
- Backend test: `backend/test/voiceRoute.test.ts`: `S4-26 a voice hold from a paired token that is not the allowlisted approver is refused NOT_APPROVER`

## How to check

- Check the audio route first (speakers into the built-in mic, or a loopback device the operator installs).
- Frame before, play the clip, take frames every 40 ms. The store shows the request `held` with source `voice`.
- Other words: `heard` is `none` and nothing is decided (`voice-lens.md`).

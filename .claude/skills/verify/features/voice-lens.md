# Voice to lens

The boundary between the glasses mic, the voice route and the lens: the lens captures a 2-second clip (RMS above 1,000) on a card screen, uploads it to `POST /api/voice`, and the backend answers with the action and the delay; it returns the heard words only for a hold. Voice can hold. Voice never approves.

## Trigger

A machine-voice clip played into the built-in microphone while a card screen (L1, L5, L7) is up. The mic is closed on L0, L3, L4, L6, L10 and L11.

## Screen

- A heard "hold" or "hold payment": the held result screen with `Heard: Hold payment. (<ms> ms)` on the status line.
- Empty or whitespace-only speech (room noise): no `heard` slot, so the lens shows nothing new. The backend writes one `voice.heard` log line (`chars`, `action`, `delay_ms`, no text) for each result.
- Any other words, or "approve": the backend stores and answers `heard` with empty text and `action: none`, so it keeps none of those words. The card stays. L8 is the heard-none state: the status line reads `Heard something. Say hold or tap.` and never shows the words heard; the card help line stays. Unit tests on the lens copy: `app/test/resultScreens.test.ts`: `L8 heard words that are not a command: a fixed line, the card help stays, the card stays` and `L8 never shows the words it heard, and an empty text gives the same line`.

## Evidence

- `evidence/voice/lens-before-hold.png`, then `evidence/voice/lens-held-by-voice.png`.
- `evidence/voice/lens-before-approve.png`, then `evidence/voice/lens-after-approve.png` (byte-equal: voice approve decided nothing; captured before L8, so a new capture shows the L8 status and help lines for 3 seconds).
- App test: `app/test/voice.test.ts`: `R2: the capture starts at the first frame above 1,000 RMS and sends 2 seconds`
- App test: `app/test/voice.test.ts`: `TC29: voice sends the clip only and never a decision, even when the answer says approve`
- Backend test: `backend/test/voiceRoute.test.ts`: `§8 voice words other than an exact command set heard none and decide nothing`
- Backend test: `backend/test/voiceRoute.test.ts`: `speech that is not a hold leaves none of its words in the database, the lens poll or the voice answer`
- Backend test: `backend/test/voiceRoute.test.ts`: `§8 voice a speech-to-text failure answers 503 and sets no heard and no decision`

## How to check

- Check the audio route first. Start the simulator with `--aid coreaudio:BuiltInMicrophoneDevice` and play the clip from the speakers.
- Frame before, play the clip, take frames every 40 ms. Read the store: `heard`, action and source.
- Run `node --test 'backend/test/**/*.test.ts'` and `node --test 'app/test/**/*.test.ts'`. The speech engine tests use clips on disk.

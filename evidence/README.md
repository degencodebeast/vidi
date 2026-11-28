# Evidence

Proof files for each build ticket. Lens images are the simulator framebuffer (`GET /api/screenshot/glasses`, 576 x 288 RGBA with a transparent background), placed on black and scaled 2x for reading. Test data only.

| File | Ticket | What it shows |
| --- | --- | --- |
| `t01-lens-idle.png` | 1, walking skeleton | The lens idle screen from the live backend: "0 pending." |
| `t01-lens-card.png` | 1, walking skeleton | After `/request 7,800 USDC to Test Vendor A: Q4 hosting` from the test teammate in the test group: the bot posted card message 7, and the lens shows request #1. |
| `t01-lens-live-update.png` | 1, walking skeleton | With the app left open (last page load 01:59:24 UTC), a second `/request 0.10 USD to Apify: page check budget` from the test teammate (card message 9, 01:59:54 UTC) changed the lens to "PENDING 1/2" through the long poll, with no reload. |
| `verify-helper-skeleton-card.png` | verify helper | The skeleton lens card (one pending request, test data from a stand-in backend), captured by the helper self-test: `GET /api/screenshot/glasses` placed on black and scaled 2x. |
| `k14b/unpaired-no-card.png` | pairing on the phone | Lens before pairing: no device token, so the backend answers `paired: false` and the lens shows "Not paired." with no card. Test data, local backend. |
| `k14b/paired-card.png` | pairing on the phone | Same app after the page took the code once (`?code=`, test code) and stored the device token: the lens sends `X-Device-Token` and shows the skeleton card (7,800 USDC to Test Vendor A, test data). |
| `k03a/lens-unpaired.png` | verify skill, first scene | Fresh backend data on the test bot (long polling, 127.0.0.1 only): the lens has no device token and shows "Not paired." |
| `k03a/lens-paired.png` | verify skill, first scene | After `/pair` in the private chat with the test bot (code sent as bot message 14) and the code given to the pairing page once by `?code=`: the lens shows "APPROVE OR HOLD  test team / 0 pending." No log line holds the code. |
| `k03a/lens-card.png` | verify skill, first scene | After the test teammate sent `/request 7,800 USDC to Test Vendor A: Q4 hosting` in the test group (11:08 Lagos): the backend logged `intake.created` request 1 and `telegram.sent` to the group (message 16); the operator saw the card "[PENDING] #1 \| 7,800 USDC -> Test Vendor A \| Q4 hosting \| from Test requester 11:08 \| terms #d5d8 / Test data. No real payments." with Hold and Why; the lens shows "PENDING 1/1 #1, 7,800 USDC -> Test Vendor A, Q4 hosting". Open fault: the lens "From:" line shows the requester's Telegram user id, not the display name "Test requester". |
| `k15a/l1-1of3-before-swipe.png` | lens shell | Four fixed containers, layout B, from a local stand-in serving made-up test data (three pending cards, `paired: true`, `queue_count: 3`): L1 for #12, `KNOWN PAYEE, last 2,400`, `78% of cap`, `1 of 3   #12`, `7,800 USDC to Test Vendor A, Q4 hosting, Test requester, 14:30`, help line. |
| `k15a/l1-after-swipe-down.png` | lens shell | One simulator `down` input later, with no backend change: the banner reads `NEW PAYEE !` (brightest level), `22% of cap`, `2 of 3   #13`; body `2,150 USDC to Test Vendor C, Booth rental`. Swipe down moves to the next card. |
| `k15a/l1a-agent-3x-card.png` | lens shell | A second `down`: L1a for #15, `AGENT REQUEST`, `10% of cap`, `3 of 3   #15`, body `pagelog-stand-in asks: raise my cap to USD 0.10?`. |
| `k15a/l1-selftest-1of3.png` | verify helper | The helper self-test frame with the new three-card stand-in body: the same L1 screen as the first row. |

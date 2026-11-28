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

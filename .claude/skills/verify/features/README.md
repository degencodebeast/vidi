# Feature map

One file per user-facing feature or boundary check. Each file has four parts: Trigger (what the user does), Screen (what the lens or the card shows), Evidence (real files and tests, or "none yet"), How to check (the steps with this skill's harness). The recipes in `../SKILL.md` (Drive) are the steps; these files say what to look at.

`map.test.mjs` checks that every row below has its file, that each file has these four parts, and that every evidence path and named test exists. Run it with `node --test .claude/skills/verify/features/map.test.mjs`.

## Scenes

| Feature | File | Proved by a live run |
| --- | --- | --- |
| Street opening (simulated lens view) | `street-opening.md` | no |
| Pair the lens from the phone page | `pairing.md` | yes, through `?code=` |
| `/request` in the group, card in the group and on the lens | `request-card.md` | yes |
| 3-card queue in layout B with trust badges | `queue-layout-b.md` | stand-in data only |
| Approve by tap or voice, the cancel window, cancel by swipe | `approve-tap-voice-cancel.md` | tap yes; voice and cancel: no |
| Hold by voice | `hold-by-voice.md` | yes |
| Hold after approval (`409 held_after_approval`) | `hold-after-approval.md` | no |
| Void after amend (`409 voided_after_edit`) | `void-after-amend.md` | yes |
| Double consume (`409 already_consumed`) | `double-consume.md` | yes |
| PAIR_LOCKED | `pair-locked.md` | no |
| Audit thread | `audit-thread.md` | yes |
| Telegram card with Hold and Why only | `card-buttons.md` | yes |
| Why and the teammate reply | `why-teammate-reply.md` | yes |
| Refusals and `refusals.log` | `refusals.md` | partly |
| Agent request through the hook | `agent-request-hook.md` | no |

## Boundary checks

Each one proves the two sides of one seam together, after both sides exist.

| Boundary | File | Proved by a live run |
| --- | --- | --- |
| Telegram to backend | `telegram-backend.md` | yes |
| Backend to lens | `backend-lens.md` | yes |
| Backend to spender | `backend-spender.md` | yes |
| Voice to lens | `voice-lens.md` | yes |

## Known limits

- Shadow timers do not fire in the simulator. The 3-second result screens and the 3-second expiry of `heard` and `last_event` run on the backend clock, so a frame taken a few seconds late can miss them. Take frames about every 40 ms with `sim.mjs take`, or read the backend's fake-clock tests.
- The agent hook route and the approve cancel window are not built yet. Their files say so.

# Agent request through the hook

An agent asks for a spend through a signed call to `POST /hook/request`. The card reads `AGENT REQUEST` on the lens (L1a). The approver decides like any other card.

## Trigger

A signed `POST /hook/request` from an agent (HMAC with the hook secret). The route is in the route table but not built in the backend yet.

## Screen

L1a: `AGENT REQUEST`, the cap share, `<n> of <m>`, and the ask in the body, for example `pagelog-stand-in asks: raise my cap to USD 0.10?`.

## Evidence

- Lens frame from a stand-in: `evidence/lens-queue/l1a-agent-3of3.png`.
- App test: `app/test/screens.test.ts`: `L1a pending (agent): AGENT REQUEST banner and the ask in the body`
- Live hook call: none yet. `BAD_SIGNATURE` and `DUPLICATE_REQUEST_KEY` replay lines wait for the route.

## How to check

- Today only the lens drawing is checkable: run `node --test 'app/test/**/*.test.ts'`.
- When the route exists, send one signed call to `127.0.0.1:8787/hook/request`, then take a lens frame, and add the evidence.

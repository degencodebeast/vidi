# Hosting the backend on the VPS

The backend runs in one Docker container on the VPS, behind the Coolify Traefik proxy. The proxy passes only the five lens routes. The spender and the agent reach the other routes over an SSH tunnel to the VPS loopback.

Files:

- `Dockerfile`: the backend image. node:24-slim, whisper.cpp built from a pinned release tag, the ggml base.en model checked by size and sha256, production packages only, the non-root `node` user, state on the `/data` volume.
- `Dockerfile.dockerignore`: the build context. Only `package.json`, `package-lock.json`, `backend/src/` and `deploy/start.sh` go to the builder.
- `../.dockerignore` (repo root): for the legacy builder, which does not read `Dockerfile.dockerignore`. It leaves out `.env` files, `.worktrees`, `node_modules`, `evidence`, local data and `.git`, so no settings file is sent to the Docker daemon.
- `start.sh`: starts whisper-server on 127.0.0.1 inside the container, then the backend.
- `glancegate.traefik.yaml`: the Traefik v3 file-provider routes. `backend/test/hostingRoutes.test.ts` checks it.

The Mac setup does not change. With no new settings, the backend listens on 127.0.0.1:8787 and uses Parakeet.

## Pinned values

The Dockerfile pins the official values. The build stops when any one of them does not match.

| ARG | Value | Source |
|---|---|---|
| `WHISPER_CPP_TAG` | `v1.9.6` | release tag on github.com/ggml-org/whisper.cpp |
| `WHISPER_MODEL_FILE` | `ggml-base.en.bin` | huggingface.co/ggerganov/whisper.cpp, the source of the official download script |
| `WHISPER_MODEL_SIZE` | `147964211` (bytes) | the same file |
| `WHISPER_MODEL_SHA256` | `a03779c86df3323075f5e796cb2ce5029f00ec8869eee3fdfb897afe36c6d002` | the same file |

The model URL names the `main` branch, not a commit. That is why the build checks both the size and the sha256. To change a value, change it in the Dockerfile in a commit. Do not pass it with `--build-arg` only, because then the repo does not show what was built.

## Settings on the VPS

Write the settings to `/etc/glancegate/backend.env` (owner root, mode 600). The image holds no secret.

Required:

- `TELEGRAM_BOT_TOKEN`
- `TELEGRAM_BOT_USERNAME`
- `TELEGRAM_GROUP_CHAT_ID`
- `TELEGRAM_APPROVER_USER_ID`
- `TELEGRAM_TEST_TEAMMATE_USER_ID`
- `AOH_HOOK_SECRET` (the agent hook; without it the hook answers 503)
- `GG_SPENDER_SECRET` (to check the spender's transfer note; without it the note route answers 503)

Optional: `AOH_CAP_USDC` (a lower demo cap).

Not on the VPS: no spender key (the Arc test key stays with the spender on the Mac) and no Anthropic key (the agent runs on the Mac).

The image sets these, so do not put them in the file: `AOH_HOST=0.0.0.0`, `AOH_PORT=8787`, `AOH_SPEECH_ENGINE=whisper`, `AOH_WHISPER_BINARY`, `AOH_WHISPER_MODEL`, `AOH_WHISPER_PORT=8080`, `AOH_DB_PATH=/data/approve-or-hold.sqlite`, `AOH_REFUSALS_LOG=/data/refusals.log`.

`AOH_HOST` accepts only `127.0.0.1` (the default) or `0.0.0.0`. Any other value stops the backend at start.

## One place runs the bot at a time

Telegram gives updates to one poller only. Stop the Mac backend before you start the VPS container, and stop the container before you start the Mac backend. If both run, each gets `409 Conflict`; the backend logs one `telegram.poll_conflict` line at most once a minute and polls again every 30 seconds.

## Build and run

On the VPS, from a checkout of the merged commit:

```sh
docker build -f deploy/Dockerfile -t glancegate:local .
```

Check the proxy's entry point and certificate resolver names. The Traefik file uses `http`, `https` and `letsencrypt`:

```sh
docker inspect coolify-proxy --format '{{json .Config.Cmd}}'
```

Run the container:

```sh
docker run -d --name glancegate \
  --network coolify \
  --init \
  --stop-timeout 60 \
  -p 127.0.0.1:8787:8787 \
  -v glancegate-data:/data \
  --env-file /etc/glancegate/backend.env \
  --restart unless-stopped \
  glancegate:local
```

- `--network coolify`: Traefik reaches the container as `http://glancegate:8787`.
- `-p 127.0.0.1:8787:8787`: the port is open on the VPS loopback only, for the SSH tunnel. No public port.
- `--init`: tini runs as process 1. On `docker stop` it passes the stop signal to the backend, its one child. whisper-server gets no signal; it ends when the container stops.
- `--stop-timeout 60`: the time the backend gets to stop before Docker kills it. The stop takes up to 15 seconds (a voice call or a transfer check in progress):
  - The Telegram poll and any poll wait end at once.
  - Open requests, such as a lens long poll, get up to 5 seconds. Then their connections are closed.
  - Apart from a stop, a request that takes more than 30 seconds to arrive in full gets a 408 answer, and its connection closes.
  - Then the backend closes the database and logs `backend.store_closed` and `backend.stopped`.
  - A voice call or a transfer check in progress keeps the process running until its own 10-second limit ends, so the process can exit up to about 15 seconds after the stop.
- A card or thread line that is being sent at the stop can be posted twice after the restart.
- Stop the container only when no card is being posted.
- On a redeploy, start the new container only after the old one exits. Two pollers on one bot token get 409 Conflict.

Then copy the Traefik file into the proxy's dynamic folder (Coolify's default is `/data/coolify/proxy/dynamic`; `docker inspect coolify-proxy --format '{{json .Mounts}}'` shows it). Traefik reads it without a restart:

```sh
cp deploy/glancegate.traefik.yaml /data/coolify/proxy/dynamic/glancegate.traefik.yaml
```

## The spender and the agent: SSH tunnel

The hook, grant, consume and transfer-note routes are not public. On the Mac, open a tunnel to the VPS loopback:

```sh
ssh -N -L 8787:127.0.0.1:8787 edgeos-vps
```

The spender and the agent then use their default `http://127.0.0.1:8787` with no change. The Mac backend must be off: the tunnel uses port 8787 on the Mac.

## The two lens app builds

- Local: `bash scripts/pack.sh <path outside the repo>`. The app calls `http://localhost:8787`.
- Hosted: `VITE_AOH_BACKEND_URL=https://glancegate.169.58.102.224.sslip.io bash scripts/pack.sh <path outside the repo>`. Give the URL with no slash at the end.

`app/app.json` allows both addresses.

## After deploy: probe from outside

Run this from the Mac over the public URL. It reads only; no request changes state. Save the lines as `evidence/hosting/probe.txt`.

```sh
H=https://glancegate.169.58.102.224.sslip.io
mkdir -p evidence/hosting
{
  curl -s -o /dev/null -w 'GET /api/health %{http_code}\n' "$H/api/health"
  for p in /hook/request /api/requests/1/grant /api/requests/1/consume /api/requests/1/transfer-note /api/requests/abc/decision; do
    printf 'POST %s ' "$p"
    curl -s -X POST -w ' %{http_code}\n' "$H$p"
  done
  curl -s -o /dev/null -w 'GET http:// %{http_code} -> %{redirect_url}\n' "http://glancegate.169.58.102.224.sslip.io/api/health"
} | tee evidence/hosting/probe.txt
```

Expected:

- `/api/health`: 200.
- The five closed paths: 404 with the body `404 page not found`, or 503 with the body `no available server` when the proxy has a catch-all router (Coolify adds one). Both bodies come from Traefik and both mean blocked. The backend answers with a JSON body, so a JSON body means the proxy passed the path.
- `http://`: 301 or 308, with a redirect to `https://`.

## Takes

The takes run against the hosted backend. The Mac backend stays off. The spender and the agent use the SSH tunnel. The lens runs the hosted build.

## Rollback

```sh
docker stop glancegate && docker rm glancegate
rm /data/coolify/proxy/dynamic/glancegate.traefik.yaml
```

The `glancegate-data` volume stays, with the SQLite file and the refusal log. Then start the Mac backend and use the local lens build.

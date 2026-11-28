#!/bin/sh
# The container start: whisper-server on loopback, then the backend in the foreground.
# The whisper-server arguments match whisperServerArgs in backend/src/whisper.ts.
set -eu
"$AOH_WHISPER_BINARY" -m "$AOH_WHISPER_MODEL" --host 127.0.0.1 --port "$AOH_WHISPER_PORT" -l en -nt &
exec node backend/src/main.ts

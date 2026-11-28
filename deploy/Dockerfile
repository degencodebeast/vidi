# GlanceGate backend with whisper.cpp speech-to-text, for the VPS.
# Build from the repo root:  docker build -f deploy/Dockerfile -t glancegate:local .
# No secret is in this image. Settings come from --env-file at run time (deploy/README.md).

# The official whisper.cpp release tag, and the official ggml base.en model with its size and sha256.
# The model URL names "main", so the model step checks both the size and the sha256 and fails on either.
ARG WHISPER_CPP_TAG=v1.9.6
ARG WHISPER_MODEL_FILE=ggml-base.en.bin
ARG WHISPER_MODEL_SIZE=147964211
ARG WHISPER_MODEL_SHA256=a03779c86df3323075f5e796cb2ce5029f00ec8869eee3fdfb897afe36c6d002

# Stage 1: build whisper-server from source at the pinned tag.
FROM node:24-slim AS whisper
ARG WHISPER_CPP_TAG
RUN apt-get update \
 && apt-get install -y --no-install-recommends build-essential cmake git ca-certificates \
 && rm -rf /var/lib/apt/lists/*
RUN git clone --depth 1 --branch "${WHISPER_CPP_TAG}" https://github.com/ggml-org/whisper.cpp /src/whisper.cpp
WORKDIR /src/whisper.cpp
# Static libraries and no OpenMP, so the one binary runs in the slim image with no extra library.
RUN cmake -B build -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF -DGGML_NATIVE=OFF -DGGML_OPENMP=OFF \
      -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_SERVER=ON \
 && cmake --build build --config Release -j --target whisper-server \
 && install -m 0755 build/bin/whisper-server /usr/local/bin/whisper-server

# Stage 2: fetch the model and check its size and sha256 in the same step.
FROM node:24-slim AS model
ARG WHISPER_MODEL_FILE
ARG WHISPER_MODEL_SIZE
ARG WHISPER_MODEL_SHA256
RUN apt-get update \
 && apt-get install -y --no-install-recommends curl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /models
# The format guard comes first: some sha256sum builds only warn on a malformed line and exit 0.
RUN echo "${WHISPER_MODEL_SHA256}" | grep -Eqx '[0-9a-f]{64}' \
 && curl -fsSL --retry 3 -o "${WHISPER_MODEL_FILE}" "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/${WHISPER_MODEL_FILE}" \
 && test "$(stat -c %s "${WHISPER_MODEL_FILE}")" = "${WHISPER_MODEL_SIZE}" \
 && echo "${WHISPER_MODEL_SHA256}  ${WHISPER_MODEL_FILE}" | sha256sum --strict -c -

# Stage 3: the backend.
FROM node:24-slim AS app
ARG WHISPER_MODEL_FILE
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY backend/src ./backend/src
COPY deploy/start.sh ./deploy/start.sh
COPY --from=whisper /usr/local/bin/whisper-server /usr/local/bin/whisper-server
COPY --from=model /models/${WHISPER_MODEL_FILE} /models/${WHISPER_MODEL_FILE}

# The container listens on every interface; the run command publishes 127.0.0.1:8787 only.
ENV AOH_HOST=0.0.0.0
ENV AOH_PORT=8787
ENV AOH_SPEECH_ENGINE=whisper
ENV AOH_WHISPER_BINARY=/usr/local/bin/whisper-server
ENV AOH_WHISPER_MODEL=/models/${WHISPER_MODEL_FILE}
ENV AOH_WHISPER_PORT=8080
# SQLite and the refusal log live on the /data volume.
ENV AOH_DB_PATH=/data/approve-or-hold.sqlite
ENV AOH_REFUSALS_LOG=/data/refusals.log

RUN mkdir -p /data && chown node:node /data
VOLUME ["/data"]
USER node
EXPOSE 8787
CMD ["sh", "deploy/start.sh"]

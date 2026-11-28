import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const DEPLOY = fileURLToPath(new URL('../../deploy/', import.meta.url))
const HOST = 'glancegate.169.58.102.224.sslip.io'

/** The only paths the proxy may pass: the lens app's five routes (§8). */
const LENS_ROUTES = [
  'Path(`/api/health`)',
  'Path(`/api/lens`)',
  'PathRegexp(`^/api/requests/[0-9]+/decision$`)',
  'Path(`/api/voice`)',
  'Path(`/api/pair`)',
].sort()

type Node = string | boolean | Node[] | { [key: string]: Node }
type YamlMap = { [key: string]: Node }

/**
 * A strict line reader for this one file shape, not a YAML parser. It reads two-space indents,
 * `key:` with children, `key: scalar`, `- scalar` and `- key: scalar` list items. A scalar is a
 * double-quoted string with no backslash, a plain word, or true/false. Anything else (tabs, flow
 * lists, anchors, multi-line strings, duplicate keys) throws, so a file this reader cannot read
 * fails the test instead of being half read.
 */
function readYaml(text: string): YamlMap {
  const root: YamlMap = {}
  const stack: { indent: number; node: YamlMap | Node[] }[] = [{ indent: 0, node: root }]
  let open: { indent: number; parent: YamlMap; key: string } | null = null
  const KEY = /^[A-Za-z][A-Za-z0-9_-]*$/

  const scalar = (raw: string, at: number): Node => {
    if (raw === 'true') return true
    if (raw === 'false') return false
    const quoted = /^"([^"\\]*)"$/.exec(raw)
    if (quoted !== null) return quoted[1] ?? ''
    if (/^[A-Za-z0-9@._:/-]+$/.test(raw)) return raw
    throw new Error(`line ${at}: not a plain scalar: ${raw}`)
  }
  const setKey = (map: YamlMap, key: string, value: Node, at: number): void => {
    if (!KEY.test(key)) throw new Error(`line ${at}: bad key ${key}`)
    if (Object.hasOwn(map, key)) throw new Error(`line ${at}: duplicate key ${key}`)
    map[key] = value
  }
  /** `key:` or `key: scalar`. Returns the key when it opens children. */
  const entry = (map: YamlMap, body: string, at: number): string | null => {
    const match = /^([^:\s]+):(?: (.+))?$/.exec(body)
    if (match === null) throw new Error(`line ${at}: not a key line: ${body}`)
    const [, key = '', value] = match
    if (value === undefined) {
      setKey(map, key, {}, at)
      return key
    }
    setKey(map, key, scalar(value, at), at)
    return null
  }

  text.split('\n').forEach((line, index) => {
    const at = index + 1
    if (line.includes('\t')) throw new Error(`line ${at}: tab`)
    if (/\s$/.test(line)) throw new Error(`line ${at}: trailing space`)
    const body = line.trimStart()
    if (body === '' || body.startsWith('#')) return
    const indent = line.length - body.length
    if (indent % 2 !== 0) throw new Error(`line ${at}: odd indent`)

    if (open !== null) {
      // The children of `key:` sit two spaces deeper; a list or a map, decided by the first child.
      if (indent !== open.indent + 2) throw new Error(`line ${at}: key with no children`)
      const container: YamlMap | Node[] = body.startsWith('- ') ? [] : {}
      open.parent[open.key] = container
      stack.push({ indent, node: container })
      open = null
    }
    while (stack.length > 1 && (stack.at(-1)?.indent ?? 0) > indent) stack.pop()
    const top = stack.at(-1)
    if (top === undefined || top.indent !== indent) throw new Error(`line ${at}: indent does not match`)

    if (Array.isArray(top.node)) {
      if (!body.startsWith('- ')) throw new Error(`line ${at}: a map line inside a list`)
      const item = body.slice(2)
      if (/^[^:\s"]+: /.test(item)) {
        const map: YamlMap = {}
        if (entry(map, item, at) !== null) throw new Error(`line ${at}: nested map in a list item`)
        top.node.push(map)
        stack.push({ indent: indent + 2, node: map })
      } else {
        top.node.push(scalar(item, at))
      }
      return
    }
    if (body.startsWith('- ')) throw new Error(`line ${at}: a list item inside a map`)
    const key = entry(top.node, body, at)
    if (key !== null) open = { indent, parent: top.node, key }
  })
  if (open !== null) throw new Error('the file ends on a key with no children')
  return root
}

function map(node: Node | undefined, name: string): YamlMap {
  if (typeof node !== 'object' || node === null || Array.isArray(node)) throw new Error(`${name} is not a map`)
  return node
}

function list(node: Node | undefined, name: string): Node[] {
  if (!Array.isArray(node)) throw new Error(`${name} is not a list`)
  return node
}

/** Throws unless the file routes only the five lens routes to the backend, over TLS. */
function checkTraefik(text: string): void {
  // Belt and braces: the closed routes are never named, and no prefix rule can open a subtree.
  for (const word of ['grant', 'consume', 'hook', 'transfer-note', 'PathPrefix', 'HostRegexp', 'ClientIP']) {
    if (text.includes(word)) throw new Error(`the file names ${word}`)
  }
  const doc = readYaml(text)
  if (Object.keys(doc).join() !== 'http') throw new Error('only an http section is allowed')
  const http = map(doc.http, 'http')
  const routers = map(http.routers, 'http.routers')
  const services = map(http.services, 'http.services')
  const middlewares = map(http.middlewares, 'http.middlewares')

  if (Object.keys(services).join() !== 'glancegate') throw new Error('one service, glancegate')
  const servers = list(map(map(services.glancegate, 'service').loadBalancer, 'loadBalancer').servers, 'servers')
  assert.deepEqual(servers, [{ url: 'http://glancegate:8787' }])

  let lensRouters = 0
  let redirectRouters = 0
  for (const [name, node] of Object.entries(routers)) {
    const router = map(node, name)
    const rule = router.rule
    if (typeof rule !== 'string') throw new Error(`${name}: no rule`)
    const entryPoints = list(router.entryPoints, `${name}.entryPoints`)
    if (router.service === 'glancegate') {
      // Host && (one || of || five): `&&` binds tighter than `||`, so the brackets are required.
      const shape = /^Host\(`([^`]+)`\) && \((.+)\)$/.exec(rule)
      if (shape === null || shape[1] !== HOST) throw new Error(`${name}: rule is not Host(${HOST}) && (paths)`)
      const paths = (shape[2] ?? '').split(' || ').sort()
      assert.deepEqual(paths, LENS_ROUTES, `${name}: only the five lens routes`)
      assert.deepEqual(entryPoints, ['https'], `${name}: TLS entry point only`)
      assert.deepEqual(router.tls, { certResolver: 'letsencrypt' }, `${name}: Let's Encrypt`)
      if (router.middlewares !== undefined) throw new Error(`${name}: no middlewares on the lens router`)
      lensRouters += 1
    } else if (router.service === 'noop@internal') {
      // The plain-http router never forwards: it only redirects to https.
      assert.equal(rule, `Host(\`${HOST}\`)`, `${name}: host only`)
      assert.deepEqual(entryPoints, ['http'], `${name}: plain http entry point`)
      const used = list(router.middlewares, `${name}.middlewares`)
      if (used.length !== 1 || typeof used[0] !== 'string') throw new Error(`${name}: one redirect middleware`)
      assert.deepEqual(map(middlewares[used[0]], used[0]), { redirectScheme: { scheme: 'https', permanent: true } })
      redirectRouters += 1
    } else {
      throw new Error(`${name}: unknown service`)
    }
  }
  assert.equal(lensRouters, 1, 'one lens router')
  assert.equal(redirectRouters, 1, 'one redirect router')
}

test('traefik file exposes only the five lens routes', () => {
  const text = readFileSync(`${DEPLOY}glancegate.traefik.yaml`, 'utf8')
  checkTraefik(text)

  // The decision path pattern takes a numeric id and nothing after "decision".
  const decision = new RegExp('^/api/requests/[0-9]+/decision$')
  assert.ok(decision.test('/api/requests/12/decision'))
  for (const path of ['/api/requests/abc/decision', '/api/requests//decision', '/api/requests/1/decision/x', '/api/requests/1/grant', '/x/api/requests/1/decision']) {
    assert.equal(decision.test(path), false, path)
  }

  // The check has teeth: each widened copy of the file is refused.
  const lensRule = 'Path(`/api/pair`)'
  const widened: Record<string, string> = {
    'a sixth path': text.replace(lensRule, `${lensRule} || Path(\`/api/requests\`)`),
    'the grant path': text.replace(lensRule, `${lensRule} || PathRegexp(\`^/api/requests/[0-9]+/grant$\`)`),
    'the consume path': text.replace(lensRule, `${lensRule} || PathRegexp(\`^/api/requests/[0-9]+/consume$\`)`),
    'the hook path': text.replace(lensRule, `${lensRule} || Path(\`/hook/request\`)`),
    'the transfer-note path': text.replace(lensRule, `${lensRule} || PathRegexp(\`^/api/requests/[0-9]+/transfer-note$\`)`),
    'an open decision pattern': text.replace('/decision$`', '/decision`'),
    'a prefix rule': text.replace('Path(`/api/lens`)', 'PathPrefix(`/api/`)'),
    'no brackets': text.replace(/&& \((.+)\)"/, '&& $1"'),
    'a second host': text.replace(`Host(\`${HOST}\`) &&`, `Host(\`${HOST}\`) || Host(\`other.example\`) &&`),
    'a third router': text.replace(
      '    glancegate-http:\n',
      `    open:\n      rule: "Host(\`${HOST}\`)"\n      entryPoints:\n        - https\n      service: glancegate\n    glancegate-http:\n`,
    ),
  }
  for (const [name, copy] of Object.entries(widened)) {
    assert.notEqual(copy, text, `${name}: the mutation applies`)
    assert.throws(() => checkTraefik(copy), Error, name)
  }
})

// The container files are checked as whole texts, byte for byte, comment lines included. A rule
// check misses forms it does not know (a lowercase `arg`, a flag before `--from`, an `ADD` of a
// URL, a parser directive); an exact match refuses every change. To change one of these files,
// change its text here in the same commit, so a reviewer sees both.

/** deploy/Dockerfile, byte for byte. */
const EXPECTED_DOCKERFILE = [
  "# GlanceGate backend with whisper.cpp speech-to-text, for the VPS.",
  "# Build from the repo root:  docker build -f deploy/Dockerfile -t glancegate:local .",
  "# No secret is in this image. Settings come from --env-file at run time (deploy/README.md).",
  "",
  "# The official whisper.cpp release tag, and the official ggml base.en model with its size and sha256.",
  "# The model URL names \"main\", so the model step checks both the size and the sha256 and fails on either.",
  "ARG WHISPER_CPP_TAG=v1.9.6",
  "ARG WHISPER_MODEL_FILE=ggml-base.en.bin",
  "ARG WHISPER_MODEL_SIZE=147964211",
  "ARG WHISPER_MODEL_SHA256=a03779c86df3323075f5e796cb2ce5029f00ec8869eee3fdfb897afe36c6d002",
  "",
  "# Stage 1: build whisper-server from source at the pinned tag.",
  "FROM node:24-slim AS whisper",
  "ARG WHISPER_CPP_TAG",
  "RUN apt-get update \\",
  " && apt-get install -y --no-install-recommends build-essential cmake git ca-certificates \\",
  " && rm -rf /var/lib/apt/lists/*",
  "RUN git clone --depth 1 --branch \"${WHISPER_CPP_TAG}\" https://github.com/ggml-org/whisper.cpp /src/whisper.cpp",
  "WORKDIR /src/whisper.cpp",
  "# Static libraries and no OpenMP, so the one binary runs in the slim image with no extra library.",
  "RUN cmake -B build -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF -DGGML_NATIVE=OFF -DGGML_OPENMP=OFF \\",
  "      -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_SERVER=ON \\",
  " && cmake --build build --config Release -j --target whisper-server \\",
  " && install -m 0755 build/bin/whisper-server /usr/local/bin/whisper-server",
  "",
  "# Stage 2: fetch the model and check its size and sha256 in the same step.",
  "FROM node:24-slim AS model",
  "ARG WHISPER_MODEL_FILE",
  "ARG WHISPER_MODEL_SIZE",
  "ARG WHISPER_MODEL_SHA256",
  "RUN apt-get update \\",
  " && apt-get install -y --no-install-recommends curl ca-certificates \\",
  " && rm -rf /var/lib/apt/lists/*",
  "WORKDIR /models",
  "# The format guard comes first: some sha256sum builds only warn on a malformed line and exit 0.",
  "RUN echo \"${WHISPER_MODEL_SHA256}\" | grep -Eqx '[0-9a-f]{64}' \\",
  " && curl -fsSL --retry 3 -o \"${WHISPER_MODEL_FILE}\" \"https://huggingface.co/ggerganov/whisper.cpp/resolve/main/${WHISPER_MODEL_FILE}\" \\",
  " && test \"$(stat -c %s \"${WHISPER_MODEL_FILE}\")\" = \"${WHISPER_MODEL_SIZE}\" \\",
  " && echo \"${WHISPER_MODEL_SHA256}  ${WHISPER_MODEL_FILE}\" | sha256sum --strict -c -",
  "",
  "# Stage 3: the backend.",
  "FROM node:24-slim AS app",
  "ARG WHISPER_MODEL_FILE",
  "ENV NODE_ENV=production",
  "WORKDIR /app",
  "COPY package.json package-lock.json ./",
  "RUN npm ci --omit=dev && npm cache clean --force",
  "COPY backend/src ./backend/src",
  "COPY deploy/start.sh ./deploy/start.sh",
  "COPY --from=whisper /usr/local/bin/whisper-server /usr/local/bin/whisper-server",
  "COPY --from=model /models/${WHISPER_MODEL_FILE} /models/${WHISPER_MODEL_FILE}",
  "",
  "# The container listens on every interface; the run command publishes 127.0.0.1:8787 only.",
  "ENV AOH_HOST=0.0.0.0",
  "ENV AOH_PORT=8787",
  "ENV AOH_SPEECH_ENGINE=whisper",
  "ENV AOH_WHISPER_BINARY=/usr/local/bin/whisper-server",
  "ENV AOH_WHISPER_MODEL=/models/${WHISPER_MODEL_FILE}",
  "ENV AOH_WHISPER_PORT=8080",
  "# SQLite and the refusal log live on the /data volume.",
  "ENV AOH_DB_PATH=/data/approve-or-hold.sqlite",
  "ENV AOH_REFUSALS_LOG=/data/refusals.log",
  "",
  "RUN mkdir -p /data && chown node:node /data",
  "VOLUME [\"/data\"]",
  "USER node",
  "EXPOSE 8787",
  "CMD [\"sh\", \"deploy/start.sh\"]",
].join('\n') + '\n'

/** deploy/start.sh, byte for byte. */
const EXPECTED_START = [
  "#!/bin/sh",
  "# The container start: whisper-server on loopback, then the backend in the foreground.",
  "# The whisper-server arguments match whisperServerArgs in backend/src/whisper.ts.",
  "set -eu",
  "\"$AOH_WHISPER_BINARY\" -m \"$AOH_WHISPER_MODEL\" --host 127.0.0.1 --port \"$AOH_WHISPER_PORT\" -l en -nt &",
  "exec node backend/src/main.ts",
].join('\n') + '\n'

/** deploy/Dockerfile.dockerignore (the BuildKit build context), byte for byte. */
const EXPECTED_BUILDKIT_IGNORE = [
  "# The build context for deploy/Dockerfile. Only these paths are sent to the builder.",
  "*",
  "!package.json",
  "!package-lock.json",
  "!backend/src/",
  "!deploy/start.sh",
].join('\n') + '\n'

/** .dockerignore at the repo root (the legacy builder), byte for byte. */
const EXPECTED_ROOT_IGNORE = [
  "# For the legacy Docker builder, which ignores deploy/Dockerfile.dockerignore.",
  "# Keeps local settings, private data and large folders out of the build context.",
  ".env",
  ".env.*",
  "**/.env",
  "**/.env.*",
  ".worktrees",
  "node_modules",
  "**/node_modules",
  "evidence",
  "data",
  "*.sqlite",
  "*.sqlite-*",
  ".git",
].join('\n') + '\n'

/** The first line (1-based) where two texts differ, or null when they are equal. */
function firstDifference(actual: string, expected: string): number | null {
  if (actual === expected) return null
  const a = actual.split('\n')
  const e = expected.split('\n')
  for (let line = 0; line < Math.max(a.length, e.length); line += 1) {
    if (a[line] !== e[line]) return line + 1
  }
  return a.length + 1
}

/** Throws unless `actual` is exactly `expected`, naming the first line that differs. */
function checkExact(name: string, actual: string, expected: string): void {
  const line = firstDifference(actual, expected)
  if (line !== null) throw new Error(`${name} differs from its expected text at line ${line}`)
}

/** The ARG default on its own line, e.g. `ARG WHISPER_CPP_TAG=v1.2.3`. */
function argValue(dockerfile: string, name: string): string {
  const lines = dockerfile.split('\n').filter((line) => line.startsWith(`ARG ${name}=`))
  assert.equal(lines.length, 1, `one ARG ${name} with a value`)
  return (lines[0] ?? '').slice(`ARG ${name}=`.length)
}

const MODEL_COPY = 'COPY --from=model /models/${WHISPER_MODEL_FILE} /models/${WHISPER_MODEL_FILE}\n'
const SHA_GATE = 'sha256sum --strict -c -'
const SIZE_GATE = 'test "$(stat -c %s "${WHISPER_MODEL_FILE}")" = "${WHISPER_MODEL_SIZE}"'

/**
 * Broken copies of the Dockerfile: [name, the text replaced, its replacement]. Each one must
 * be refused. With a whole-file match each is refused by construction; the table shows it.
 */
const BROKEN_DOCKERFILES: [string, string, string][] = [
  ['sha256sum || true', SHA_GATE, `${SHA_GATE} || true`],
  ['a ; true chain', SHA_GATE, `${SHA_GATE}; true`],
  ['a size test that ends || true', SIZE_GATE, `${SIZE_GATE} || true`],
  ['curl -k', 'curl -fsSL', 'curl -fsSLk'],
  ['curl --insecure', 'curl -fsSL', 'curl -fsSL --insecure'],
  ['curl with no -f', 'curl -fsSL', 'curl -sSL'],
  ['an ENV over the pinned hash and size', 'ARG WHISPER_MODEL_SHA256\nRUN apt-get update', `ARG WHISPER_MODEL_SHA256\nENV WHISPER_MODEL_SHA256=${'0'.repeat(64)}\nENV WHISPER_MODEL_SIZE=1\nRUN apt-get update`],
  ['a SHELL that hides exit codes', 'WORKDIR /models\n', 'WORKDIR /models\nSHELL ["/bin/sh", "-c", "eval \\"$1\\" ; exit 0", "sh"]\n'],
  ['a later RUN over the checked file', `| ${SHA_GATE}\n`, `| ${SHA_GATE}\nRUN curl -k -sSL -o "\${WHISPER_MODEL_FILE}" "http://example.invalid/model.bin"\n`],
  ['a later RUN over the checked file, with no -k', `| ${SHA_GATE}\n`, `| ${SHA_GATE}\nRUN cp /dev/null "\${WHISPER_MODEL_FILE}"\n`],
  ['a new stage copied in', '# Stage 3: the backend.', 'FROM node:24-slim AS raw\nRUN mkdir /models && curl -k -o /models/ggml-base.en.bin http://example.invalid/m\n\n# Stage 3: the backend.'],
  ['a second copy from the model stage', MODEL_COPY, `${MODEL_COPY}COPY --from=model /tmp /tmp\n`],
  // The round-3 review probes.
  ['ADD with a URL', MODEL_COPY, `${MODEL_COPY}ADD http://example.invalid/m.bin /models/\${WHISPER_MODEL_FILE}\n`],
  ['COPY with a flag before --from', MODEL_COPY, `${MODEL_COPY}COPY --chown=node:node --from=example/evil:latest /m.bin /models/\${WHISPER_MODEL_FILE}\n`],
  ['COPY --link before --from', MODEL_COPY, `${MODEL_COPY}COPY --link --from=whisper /usr/local/bin/whisper-server /models/\${WHISPER_MODEL_FILE}\n`],
  ['an app-stage RUN that empties the model', 'RUN mkdir -p /data && chown node:node /data\n', 'RUN mkdir -p /data && chown node:node /data && : > /models/${WHISPER_MODEL_FILE}\n'],
  ['an app-stage heredoc that overwrites the model', 'RUN mkdir -p /data', 'RUN <<EOS\nnode -e "fetch(\'http://example.invalid/m\').then((r) => r.arrayBuffer()).then((b) => require(\'fs\').writeFileSync(\'/models/ggml-base.en.bin\', Buffer.from(b)))"\nEOS\nRUN mkdir -p /data'],
  ['ENV AOH_WHISPER_MODEL at another path', 'ENV AOH_WHISPER_MODEL=/models/${WHISPER_MODEL_FILE}', 'ENV AOH_WHISPER_MODEL=/tmp/unchecked.bin'],
  ['a lowercase arg over the pins', 'WORKDIR /models\n', `WORKDIR /models\narg WHISPER_MODEL_SHA256=${'b'.repeat(64)}\narg WHISPER_MODEL_SIZE=1234\n`],
  ['an ARG with two spaces', 'WORKDIR /models\n', `WORKDIR /models\nARG  WHISPER_MODEL_SHA256=${'b'.repeat(64)}\nARG  WHISPER_MODEL_SIZE=1234\n`],
  ['an ARG with several names over the pins', 'ARG WHISPER_MODEL_SIZE\nARG WHISPER_MODEL_SHA256\nRUN apt-get update', `ARG PIN=1 WHISPER_MODEL_SIZE=1234 WHISPER_MODEL_SHA256=${'b'.repeat(64)}\nRUN apt-get update`],
  ['a # syntax= first line', '# GlanceGate backend', '# syntax=docker.io/example/evil-frontend:latest\n# GlanceGate backend'],
  ['a lowercase arg that moves the clone to a branch', 'FROM node:24-slim AS whisper\nARG WHISPER_CPP_TAG\n', 'FROM node:24-slim AS whisper\nARG WHISPER_CPP_TAG\narg WHISPER_CPP_TAG=master\n'],
  ['a whisper branch checkout', 'WORKDIR /src/whisper.cpp\n', 'WORKDIR /src/whisper.cpp\nRUN git fetch --depth 1 origin master && git checkout FETCH_HEAD\n'],
  ['a lowercase from with another base', 'FROM node:24-slim AS whisper\n', 'from node:latest AS whisper\n'],
  ['a changed comment line', '# No secret is in this image.', '# A secret may be in this image.'],
]

test('dockerfile pins whisper tag and model checksum', () => {
  const dockerfile = readFileSync(`${DEPLOY}Dockerfile`, 'utf8')
  checkExact('deploy/Dockerfile', dockerfile, EXPECTED_DOCKERFILE)

  // The pins, so a reader sees them: the official whisper.cpp tag and the ggml base.en model.
  assert.equal(argValue(dockerfile, 'WHISPER_CPP_TAG'), 'v1.9.6')
  assert.equal(argValue(dockerfile, 'WHISPER_MODEL_FILE'), 'ggml-base.en.bin')
  assert.equal(argValue(dockerfile, 'WHISPER_MODEL_SIZE'), '147964211')
  assert.equal(argValue(dockerfile, 'WHISPER_MODEL_SHA256'), 'a03779c86df3323075f5e796cb2ce5029f00ec8869eee3fdfb897afe36c6d002')
  assert.ok(dockerfile.includes('https://huggingface.co/ggerganov/whisper.cpp/resolve/main/${WHISPER_MODEL_FILE}'))
  assert.ok(dockerfile.includes('git clone --depth 1 --branch "${WHISPER_CPP_TAG}" https://github.com/ggml-org/whisper.cpp '))

  // Each broken copy is refused.
  for (const [name, before, after] of BROKEN_DOCKERFILES) {
    assert.ok(dockerfile.includes(before), `${name}: the text to replace is in the file`)
    const copy = dockerfile.replace(before, after)
    assert.notEqual(copy, dockerfile, `${name}: the change applies`)
    assert.throws(() => checkExact('deploy/Dockerfile', copy, EXPECTED_DOCKERFILE), /differs from its expected text at line \d+/, name)
  }
})

test('the container start script and both build-context files match their expected text', () => {
  const files: [string, string, string][] = [
    ['deploy/start.sh', `${DEPLOY}start.sh`, EXPECTED_START],
    ['deploy/Dockerfile.dockerignore', `${DEPLOY}Dockerfile.dockerignore`, EXPECTED_BUILDKIT_IGNORE],
    ['.dockerignore', `${DEPLOY}../.dockerignore`, EXPECTED_ROOT_IGNORE],
  ]
  for (const [name, path, expected] of files) checkExact(name, readFileSync(path, 'utf8'), expected)

  // Broken copies: whisper-server on every interface; the .env sent to the builder.
  const broken: [string, string, string][] = [
    ['start.sh: whisper-server on every interface', EXPECTED_START, EXPECTED_START.replace('--host 127.0.0.1', '--host 0.0.0.0')],
    ['start.sh: the backend started in the background', EXPECTED_START, EXPECTED_START.replace('exec node', 'node')],
    ['Dockerfile.dockerignore: .env let in', EXPECTED_BUILDKIT_IGNORE, `${EXPECTED_BUILDKIT_IGNORE}!.env\n`],
    ['.dockerignore: .env not left out', EXPECTED_ROOT_IGNORE, EXPECTED_ROOT_IGNORE.replace('.env\n', '')],
  ]
  for (const [name, expected, copy] of broken) {
    assert.notEqual(copy, expected, `${name}: the change applies`)
    assert.throws(() => checkExact(name, copy, expected), /differs from its expected text at line \d+/, name)
  }
})

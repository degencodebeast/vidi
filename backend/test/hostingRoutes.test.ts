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

/** The ARG default on its own line, e.g. `ARG WHISPER_CPP_TAG=v1.2.3`. */
function argValue(dockerfile: string, name: string): string {
  const lines = dockerfile.split('\n').filter((line) => line.startsWith(`ARG ${name}=`))
  assert.equal(lines.length, 1, `one ARG ${name} with a value`)
  return (lines[0] ?? '').slice(`ARG ${name}=`.length)
}

/** Throws unless the Dockerfile pins the official whisper.cpp tag and model and gates the model step. */
function checkDockerfile(dockerfile: string): void {
  const code = dockerfile.split('\n').filter((line) => !line.trimStart().startsWith('#')).join('\n')

  // The exact stages: no extra stage can feed the image an unchecked file.
  const lines = code.split('\n')
  assert.deepEqual(
    lines.filter((line) => line.startsWith('FROM ')),
    ['FROM node:24-slim AS whisper', 'FROM node:24-slim AS model', 'FROM node:24-slim AS app'],
  )
  // No SHELL anywhere: a SHELL line can make every later RUN exit 0.
  assert.equal(lines.some((line) => /^SHELL\b/i.test(line)), false, 'no SHELL line')
  // No TLS skip anywhere in the file.
  for (const token of code.split(/\s+/)) {
    assert.equal(/^-[A-Za-z]*k[A-Za-z]*$/.test(token) || token === '--insecure', false, `a TLS skip: ${token}`)
  }

  // The model stage: ARGs, one apt step, WORKDIR, and the gate RUN last. An ENV there would
  // replace the pinned ARG values, and a later RUN could write over the checked file.
  const modelStart = lines.indexOf('FROM node:24-slim AS model')
  const modelEnd = lines.indexOf('FROM node:24-slim AS app')
  const modelStage = lines.slice(modelStart + 1, modelEnd).filter((line) => line.trim() !== '')
  for (const line of modelStage) {
    assert.equal(/^(ENV|SHELL|ONBUILD)\b/i.test(line), false, `the model stage has: ${line}`)
  }
  const modelRuns = modelStage.filter((line) => /^RUN\b/i.test(line))
  assert.equal(modelRuns.length, 2, 'the model stage has the apt RUN and the gate RUN only')
  assert.match(modelRuns.at(-1) ?? '', /^RUN echo "\$\{WHISPER_MODEL_SHA256\}" \| grep /, 'the gate RUN is the last RUN of the model stage')
  const afterGate = modelStage.slice(modelStage.indexOf(modelRuns.at(-1) ?? '') + 1)
  assert.ok(afterGate.every((line) => line.startsWith(' && ')), 'nothing follows the gate RUN in the model stage')

  // The app takes the model from the model stage, by one exact line.
  const fromModel = lines.filter((line) => /^COPY\s+--from=model\b/i.test(line))
  assert.deepEqual(fromModel, ['COPY --from=model /models/${WHISPER_MODEL_FILE} /models/${WHISPER_MODEL_FILE}'])
  const copiesFrom = lines.filter((line) => /^COPY\s+--from=/i.test(line))
  assert.deepEqual(copiesFrom, [
    'COPY --from=whisper /usr/local/bin/whisper-server /usr/local/bin/whisper-server',
    'COPY --from=model /models/${WHISPER_MODEL_FILE} /models/${WHISPER_MODEL_FILE}',
  ])

  // whisper.cpp from the official repo at one pinned release tag.
  assert.equal(argValue(code, 'WHISPER_CPP_TAG'), 'v1.9.6')
  assert.match(code, /git clone --depth 1 --branch "\$\{WHISPER_CPP_TAG\}" https:\/\/github\.com\/ggml-org\/whisper\.cpp(\.git)? /)

  // The official ggml base.en model, one pinned file, checked against one pinned sha256.
  assert.equal(argValue(code, 'WHISPER_MODEL_FILE'), 'ggml-base.en.bin')
  // The official values (147964211 bytes). The URL names "main", so both size and hash are checked.
  assert.equal(argValue(code, 'WHISPER_MODEL_SHA256'), 'a03779c86df3323075f5e796cb2ce5029f00ec8869eee3fdfb897afe36c6d002')
  assert.equal(argValue(code, 'WHISPER_MODEL_SIZE'), '147964211')
  assert.match(code, /https:\/\/huggingface\.co\/ggerganov\/whisper\.cpp\/resolve\/main\/\$\{WHISPER_MODEL_FILE\}/)
  // The model step is four gates joined by `&&`, so the step (and the build) fails on any one.
  // A format guard refuses anything but 64 hex digits before the download, because some
  // sha256sum builds only warn on a malformed line and exit 0. The URL names "main", so the
  // size and the sha256 are both checked, after the download, in the same step.
  const steps = code.split(/\nRUN /).filter((step) => step.includes('huggingface.co'))
  assert.equal(steps.length, 1, 'one model step')
  const step = (steps[0] ?? '').split(/\n(?! )/)[0]?.replace(/ \\\n /g, ' ') ?? ''
  assert.equal(step.includes('\n'), false, 'the step is one command with line continuations')
  assert.equal(step.includes('||'), false, 'no || in the model step: a failed gate must fail the build')
  assert.equal(step.includes(';'), false, 'no ; in the model step: a failed gate must fail the build')
  const gates = step.split(' && ')
  // curl fails on an HTTP error (-f) and never skips the TLS check (-k, --insecure).
  const curl = (gates.find((gate) => gate.startsWith('curl ')) ?? '').split(' ')
  assert.ok(curl.some((flag) => /^-[A-Za-z]*f[A-Za-z]*$/.test(flag)), 'curl has -f')
  assert.equal(curl.some((flag) => /^-[A-Za-z]*k[A-Za-z]*$/.test(flag) || flag === '--insecure'), false, 'curl has no -k or --insecure')
  assert.deepEqual(gates, [
    `echo "\${WHISPER_MODEL_SHA256}" | grep -Eqx '[0-9a-f]{64}'`,
    'curl -fsSL --retry 3 -o "${WHISPER_MODEL_FILE}" "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/${WHISPER_MODEL_FILE}"',
    'test "$(stat -c %s "${WHISPER_MODEL_FILE}")" = "${WHISPER_MODEL_SIZE}"',
    'echo "${WHISPER_MODEL_SHA256}  ${WHISPER_MODEL_FILE}" | sha256sum --strict -c -',
  ])

  // Runtime: production deps only, a non-root user, state on the /data volume.
  assert.match(code, /npm ci --omit=dev/)
  const users = code.split('\n').filter((line) => line.startsWith('USER '))
  assert.equal(users.at(-1), 'USER node', 'the last user is the non-root node user')
  assert.match(code, /^VOLUME \["\/data"\]$/m)
  assert.match(code, /^ENV AOH_DB_PATH=\/data\/approve-or-hold\.sqlite$/m)
  assert.match(code, /^ENV AOH_REFUSALS_LOG=\/data\/refusals\.log$/m)
  assert.match(code, /^ENV AOH_SPEECH_ENGINE=whisper$/m)
  assert.match(code, /^ENV AOH_HOST=0\.0\.0\.0$/m)

  // No secret is baked in: settings come from --env-file at run time.
  for (const name of ['TELEGRAM_BOT_TOKEN', 'AOH_HOOK_SECRET', 'GG_SPENDER_SECRET', 'ANTHROPIC', 'PRIVATE_KEY', 'GG_ARC', '.env']) {
    assert.equal(code.includes(name), false, `the Dockerfile names ${name}`)
  }
  const copies = code.split('\n').filter((line) => line.startsWith('COPY '))
  for (const copy of copies) assert.doesNotMatch(copy, /^COPY (\.|\.\/) /, 'no copy of the whole folder')
}

test('dockerfile pins whisper tag and model checksum', () => {
  const dockerfile = readFileSync(`${DEPLOY}Dockerfile`, 'utf8')
  checkDockerfile(dockerfile)

  // The check has teeth: each copy with a gate that no longer fails the build is refused.
  const sha = 'sha256sum --strict -c -'
  const size = 'test "$(stat -c %s "${WHISPER_MODEL_FILE}")" = "${WHISPER_MODEL_SIZE}"'
  const broken: Record<string, string> = {
    'sha256sum || true': dockerfile.replace(sha, `${sha} || true`),
    'a ; true chain': dockerfile.replace(sha, `${sha}; true`),
    'a size test that ends || true': dockerfile.replace(size, `${size} || true`),
    'curl -k': dockerfile.replace('curl -fsSL', 'curl -fsSLk'),
    'curl --insecure': dockerfile.replace('curl -fsSL', 'curl -fsSL --insecure'),
    'curl with no -f': dockerfile.replace('curl -fsSL', 'curl -sSL'),
    // The four review probes.
    'an ENV over the pinned hash and size': dockerfile.replace(
      'ARG WHISPER_MODEL_SHA256\nRUN apt-get update',
      `ARG WHISPER_MODEL_SHA256\nENV WHISPER_MODEL_SHA256=${'0'.repeat(64)}\nENV WHISPER_MODEL_SIZE=1\nRUN apt-get update`,
    ),
    'a SHELL that hides exit codes': dockerfile.replace('WORKDIR /models\n', 'WORKDIR /models\nSHELL ["/bin/sh", "-c", "eval \\"$1\\" ; exit 0", "sh"]\n'),
    'a later RUN over the checked file': dockerfile.replace(
      '| sha256sum --strict -c -\n',
      '| sha256sum --strict -c -\nRUN curl -k -sSL -o "${WHISPER_MODEL_FILE}" "http://example.invalid/model.bin"\n',
    ),
    'a later RUN over the checked file, with no -k': dockerfile.replace(
      '| sha256sum --strict -c -\n',
      '| sha256sum --strict -c -\nRUN cp /dev/null "${WHISPER_MODEL_FILE}"\n',
    ),
    'a new stage copied in': dockerfile
      .replace('# Stage 3: the backend.', 'FROM node:24-slim AS raw\nRUN mkdir /models && curl -k -o /models/ggml-base.en.bin http://example.invalid/m\n\n# Stage 3: the backend.')
      .replace('COPY --from=model /models/', 'COPY --from=raw /models/'),
    'a second copy from the model stage': dockerfile.replace(
      'COPY --from=model /models/${WHISPER_MODEL_FILE} /models/${WHISPER_MODEL_FILE}\n',
      'COPY --from=model /models/${WHISPER_MODEL_FILE} /models/${WHISPER_MODEL_FILE}\nCOPY --from=model /tmp /tmp\n',
    ),
  }
  for (const [name, copy] of Object.entries(broken)) {
    assert.notEqual(copy, dockerfile, `${name}: the change applies`)
    assert.throws(() => checkDockerfile(copy), Error, name)
  }
})

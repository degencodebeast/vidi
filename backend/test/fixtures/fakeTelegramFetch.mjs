// Test only: a fake fetch, loaded with `node --import` before the real backend start, so the
// backend runs with no network. It writes one JSON line per call on stderr (the method only,
// never the URL, which holds the token).
//   FAKE_GET_UPDATES=409   every getUpdates answers 409 Conflict
//   FAKE_GET_UPDATES=hold  every getUpdates holds FAKE_HOLD_MS (default 25000), then answers no update;
//                          an abort of the call's signal ends the hold at once with that abort
// Every other Bot API call answers ok; whisper-server answers an empty transcript.
const mode = process.env.FAKE_GET_UPDATES ?? 'hold'
const holdMs = Number(process.env.FAKE_HOLD_MS ?? 25_000)

const answer = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

const hold = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const wait = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => {
      clearTimeout(wait)
      reject(signal.reason)
    }, { once: true })
  })

globalThis.fetch = async (url, init = {}) => {
  const method = String(url).split('/').pop()
  process.stderr.write(`${JSON.stringify({ fake: method })}\n`)
  if (method === 'getUpdates') {
    if (mode === '409') return answer(409, { ok: false, error_code: 409, description: 'Conflict: terminated by other getUpdates request' })
    await hold(holdMs, init.signal)
    return answer(200, { ok: true, result: [] })
  }
  if (method === 'inference') return answer(200, { text: '' })
  return answer(200, { ok: true, result: { message_id: 9, chat: { id: -100, type: 'group' }, date: 0 } })
}

import type { WaNode, WaSocket } from './lib-types'

/**
 * Two things Baileys 7.0.0-rc14 forgets, without which the server holds every later message and
 * receipt until the connection is remade (D-104). Delete this file (and its call in `session.ts`)
 * when the pinned library carries both fixes: WhiskeySockets/Baileys PR #2958 (issue #2858, ack of
 * `<status>`) and PR #3014 (issues #2954 and #2960, the offline batches after the first).
 */

/** Silence after the last offline stanza before the next batch is asked for. */
const QUIET_MS = 100
const BATCH = '100'
const RETRY_MS = 1000
/** Consecutive failed requests before giving up: by then the socket is dead and its close reconnects. */
const MAX_FAILURES = 5

export interface StreamFlowDeps {
  /** This socket is still the session's current one. */
  current(): boolean
  schedule(fn: () => void, ms: number): unknown
  /** Counts for the close record (close-record.ts): acks of `status` and `offline_batch` requests sent. */
  stats?: { statusAcks: number; offlineBatches: number }
}

const isNode = (v: unknown): v is WaNode => typeof v === 'object' && v !== null && 'tag' in v && 'attrs' in v

export function keepStreamFlowing(sock: WaSocket, deps: StreamFlowDeps): void {
  ackStatuses(sock, deps)
  drainOffline(sock, deps)
}

/** Contacts' stories: told "received" and dropped. Never a read receipt, never decrypted, never sent to the app. */
function ackStatuses(sock: WaSocket, deps: StreamFlowDeps): void {
  sock.ws.on('CB:status', (node) => {
    if (!deps.current() || !isNode(node) || !node.attrs.id || !node.attrs.from) return
    const { id, from, type, participant } = node.attrs
    const attrs = { id, to: from, class: 'status', ...(type ? { type } : {}), ...(participant ? { participant } : {}) }
    void sock.sendNode({ tag: 'ack', attrs }).then(
      () => void (deps.stats && deps.stats.statusAcks++),
      () => undefined
    )
  })
}

/**
 * The server sends what was pending in batches and holds the rest, live stanzas included, until
 * asked. The library asks for the first batch; this asks for each next one, until the end marker.
 */
function drainOffline(sock: WaSocket, deps: StreamFlowDeps): void {
  let active = false
  let failures = 0
  /** Only the latest timer counts: each stanza, and the end, outdates the one before. */
  let turn = 0

  const stop = (): void => {
    active = false
    turn++
  }
  const askIn = (ms: number): void => {
    const mine = ++turn
    deps.schedule(() => {
      if (mine === turn && active && deps.current()) void ask()
    }, ms)
  }
  const ask = async (): Promise<void> => {
    const mine = turn
    try {
      await sock.sendNode({ tag: 'ib', attrs: {}, content: [{ tag: 'offline_batch', attrs: { count: BATCH } }] })
      if (deps.stats) deps.stats.offlineBatches++
      failures = 0
    } catch {
      if (++failures >= MAX_FAILURES) stop()
      else if (mine === turn && active) askIn(RETRY_MS * failures)
    }
  }

  sock.ws.on('CB:ib,,offline_preview', () => {
    stop()
    active = true
    failures = 0
  })
  sock.ws.on('CB:ib,,offline', stop)
  sock.ws.on('close', stop)
  sock.ws.on('frame', (node) => {
    // `status` stanzas count too: they take places in the batch like any other.
    if (!active || !isNode(node) || node.attrs.offline === undefined) return
    askIn(QUIET_MS)
  })
}

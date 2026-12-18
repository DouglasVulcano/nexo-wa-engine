import type { CloseAction } from './close-policy'
import type { WaNode, WaSocket } from './lib-types'
import type { CloseInfo } from './protocol'

/**
 * Why a connection closed, for the app's connection log (D-104). Only numbers and protocol tag
 * names leave here: never a jid, id, phone, name, text, key, payload or the library's error message.
 */

/** What one socket saw: kept per socket, so every count starts with its connection. */
export interface StreamStats {
  openedAt: number | null
  statusAcks: number
  offlineBatches: number
  streamError: { tag: string | null; code: string | null } | null
}

export const newStreamStats = (): StreamStats => ({ openedAt: null, statusAcks: 0, offlineBatches: 0, streamError: null })

/** A protocol word (`conflict`, `ack`, `xml-not-well-formed`) or a short number (`515`); anything else is dropped. */
export function protocolToken(v: unknown): string | null {
  if (typeof v !== 'string') return null
  return /^[a-z][a-z0-9:_-]{0,31}$/i.test(v) || /^\d{1,4}$/.test(v) ? v : null
}

const isNode = (v: unknown): v is WaNode => typeof v === 'object' && v !== null && 'tag' in v && 'attrs' in v

/** The tag of the first child and the `code` attribute of a `<stream:error>`, nothing else of it. */
export function streamErrorOf(node: WaNode): StreamStats['streamError'] {
  const first = Array.isArray(node.content) ? node.content.find(isNode) : undefined
  return { tag: protocolToken(first?.tag), code: protocolToken(node.attrs?.code) }
}

/**
 * `frame` comes before the library's own `CB:stream:error`, whose handler ends the socket: the
 * stanza is read here before the close it causes.
 */
export function watchStreamErrors(sock: WaSocket, stats: StreamStats): void {
  sock.ws.on('frame', (node) => {
    if (isNode(node) && node.tag === 'stream:error') stats.streamError = streamErrorOf(node)
  })
}

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null

/** The close code and message of `lastDisconnect`; the message only feeds the policy, never a record. */
export function closeCause(last: unknown): { code: number; message: string } {
  const err = isObj(last) && isObj(last.error) ? last.error : null
  const output = err && isObj(err.output) ? err.output : null
  const code = output && typeof output.statusCode === 'number' ? output.statusCode : 0
  return { code, message: err && typeof err.message === 'string' ? err.message : '' }
}

export function closeRecord(stats: StreamStats, i: { code: number; action: CloseAction; now: number }): CloseInfo {
  return {
    at: new Date(i.now).toISOString(),
    openMs: stats.openedAt === null ? null : Math.max(0, i.now - stats.openedAt),
    code: Number.isFinite(i.code) ? Math.trunc(i.code) : 0,
    action: i.action,
    streamError: stats.streamError,
    statusAcks: stats.statusAcks,
    offlineBatches: stats.offlineBatches
  }
}

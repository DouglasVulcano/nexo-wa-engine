import { normalizeJid } from './jid'
import { matchVote, POLL_OPTION_MAX, POLL_OPTIONS_MAX } from './normalize-rich'
import type { EngineEvent, PeerAddress, StoredPoll } from './protocol'

/**
 * Polls known to this process (id -> options, secret, chat) and the decryption of their votes.
 * The engine has no database: polls come from what it sends or receives while running and from
 * `pollSecrets` (the app hands back the ones it persisted). A vote for a poll not known yet waits
 * a while in a small queue, so a vote that arrives before the app's `pollSecrets` is not lost.
 */

const POLL_MEMORY = 1000
const PENDING_MAX = 200
const PENDING_TTL_MS = 15 * 60_000

export interface PollVoteCtx {
  pollCreatorJid: string
  pollMsgId: string
  pollEncKey: Uint8Array
  voterJid: string
}

/** Baileys' `decryptPollVote`, returning the selected option hashes; throws when the context is wrong. */
export type DecryptVote = (vote: { encPayload: Uint8Array; encIv: Uint8Array }, ctx: PollVoteCtx) => Uint8Array[]

interface Known {
  peer: PeerAddress
  fromMe: boolean
  options: string[]
  key: Uint8Array
}

/** An encrypted vote as it arrived (`pollUpdateMessage`), with what is needed to place it. */
export interface RawVote {
  pollId: string
  /** The chat the vote came in. */
  peer: PeerAddress
  /** This account voted (from the phone). */
  fromMe: boolean
  encPayload: Uint8Array
  encIv: Uint8Array
  ts: number
}

export interface PollsDeps {
  decrypt: DecryptVote
  own(): { jid: string | null; lid: string | null }
  now(): number
}

const samePeer = (a: PeerAddress, b: PeerAddress): boolean =>
  (a.jid !== null && a.jid === b.jid) || (a.lid !== null && a.lid === b.lid) || (a.phone !== null && a.phone === b.phone)

const ids = (...v: Array<string | null | undefined>): string[] =>
  [...new Set(v.map((x) => normalizeJid(x ?? null)).filter((x): x is string => x !== null))]

export class PollStore {
  private readonly polls = new Map<string, Known>()
  private pending: Array<RawVote & { at: number }> = []

  constructor(private readonly deps: PollsDeps) {}

  /** Remembers a poll; false when it is unusable (no 32-byte secret, no options). Returns votes it unblocked. */
  add(id: string, poll: Omit<StoredPoll, 'id'>): EngineEvent[] | false {
    const key = typeof poll.secret === 'string' ? Buffer.from(poll.secret, 'base64') : null
    const options = Array.isArray(poll.options)
      ? poll.options.filter((o): o is string => typeof o === 'string').slice(0, POLL_OPTIONS_MAX).map((o) => o.slice(0, POLL_OPTION_MAX))
      : []
    if (!id || typeof id !== 'string' || !key || key.length !== 32 || options.length === 0 || !poll.peer) return false
    this.polls.delete(id)
    this.polls.set(id, { peer: poll.peer, fromMe: poll.fromMe === true, options, key: new Uint8Array(key) })
    if (this.polls.size > POLL_MEMORY) this.polls.delete(this.polls.keys().next().value as string)
    const waiting = this.pending.filter((v) => v.pollId === id)
    if (waiting.length === 0) return []
    this.pending = this.pending.filter((v) => v.pollId !== id)
    return waiting.map((v) => this.decode(v)).filter((e): e is EngineEvent => e !== null)
  }

  /** The `poll-vote` event of a vote, null when it cannot be read (unknown poll: queued). */
  vote(v: RawVote): EngineEvent | null {
    if (!this.polls.has(v.pollId)) {
      const now = this.deps.now()
      this.pending = this.pending.filter((p) => now - p.at < PENDING_TTL_MS)
      this.pending.push({ ...v, at: now })
      if (this.pending.length > PENDING_MAX) this.pending.shift()
      return null
    }
    return this.decode(v)
  }

  private decode(v: RawVote): EngineEvent | null {
    const poll = this.polls.get(v.pollId)
    // A vote only counts in the chat its poll lives in.
    if (!poll || !samePeer(poll.peer, v.peer)) return null
    const own = this.deps.own()
    const creators = poll.fromMe ? ids(own.jid, own.lid) : ids(poll.peer.jid, poll.peer.lid)
    const voters = v.fromMe ? ids(own.jid, own.lid) : ids(v.peer.jid, v.peer.lid)
    // Which address (phone or LID) the vote was signed with is not knowable up front; AES-GCM tells.
    for (const pollCreatorJid of creators) {
      for (const voterJid of voters) {
        try {
          const selected = this.deps.decrypt(
            { encPayload: v.encPayload, encIv: v.encIv },
            { pollCreatorJid, pollMsgId: v.pollId, pollEncKey: poll.key, voterJid }
          )
          return {
            type: 'poll-vote',
            peer: v.peer,
            pollId: v.pollId,
            voter: v.fromMe ? 'me' : 'peer',
            options: matchVote(poll.options, selected),
            ts: v.ts
          }
        } catch {
          /* wrong address pair: try the next */
        }
      }
    }
    return null
  }
}

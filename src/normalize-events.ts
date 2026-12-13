import { emojiOf, matchVote } from './normalize-rich'
import { peerOfKey, toMillis, toNumber, unwrapContent, type RawMessage } from './normalize'
import type { RawVote } from './polls'
import type { EngineEvent } from './protocol'

/** Reactions and encrypted poll votes from their Baileys shapes. Pure; 1:1 chats only, like messages. */

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const bytes = (v: unknown): Uint8Array | null => (v instanceof Uint8Array && v.length > 0 ? v : null)
const MAX_ID = 128

/**
 * One item of Baileys' `messages.reaction`: `key` is the message reacted to (already turned to our
 * point of view by Baileys), `reaction.key` the reaction's own message.
 */
export function normalizeReaction(item: unknown, now: number): Extract<EngineEvent, { type: 'reaction' }> | null {
  if (!isObj(item) || !isObj(item.key) || !isObj(item.reaction) || !isObj(item.reaction.key)) return null
  const target = item.key
  const own = item.reaction.key as RawMessage['key']
  const messageId = typeof target.id === 'string' && target.id.length <= MAX_ID ? target.id : null
  const peer = peerOfKey(own)
  if (!messageId || !peer) return null
  const ms = toNumber(item.reaction.senderTimestampMs)
  return {
    type: 'reaction',
    peer,
    messageId,
    fromMe: target.fromMe === true,
    emoji: emojiOf(item.reaction.text),
    by: own.fromMe === true ? 'me' : 'peer',
    ts: ms > 0 ? ms : now
  }
}

/** The encrypted vote of a `pollUpdateMessage`, null for anything else. */
export function voteOf(raw: RawMessage): RawVote | null {
  const peer = peerOfKey(raw.key)
  const c = unwrapContent(raw.message)
  const u = c && isObj(c.pollUpdateMessage) ? c.pollUpdateMessage : null
  if (!peer || !u || !isObj(u.pollCreationMessageKey) || !isObj(u.vote)) return null
  const pollId = u.pollCreationMessageKey.id
  const encPayload = bytes(u.vote.encPayload)
  const encIv = bytes(u.vote.encIv)
  if (typeof pollId !== 'string' || !pollId || pollId.length > MAX_ID || !encPayload || !encIv) return null
  const ms = toNumber(u.senderTimestampMs)
  return { pollId, peer, fromMe: raw.key.fromMe === true, encPayload, encIv, ts: ms > 0 ? ms : toMillis(raw.messageTimestamp) }
}

/**
 * Votes a history sync already carries on the poll itself (`pollUpdates`, decrypted by the phone):
 * the latest per voter, as `poll-vote` events.
 */
export function historyVotes(raw: unknown, pollId: string, options: string[], peer: RawVote['peer']): Array<Extract<EngineEvent, { type: 'poll-vote' }>> {
  const updates = isObj(raw) && Array.isArray(raw.pollUpdates) ? raw.pollUpdates.filter(isObj).slice(-50) : []
  const latest = new Map<'me' | 'peer', { selected: Uint8Array[]; ts: number }>()
  for (const u of updates) {
    const key = isObj(u.pollUpdateMessageKey) ? u.pollUpdateMessageKey : null
    const vote = isObj(u.vote) ? u.vote : null
    if (!key || !vote) continue
    const voter = key.fromMe === true ? 'me' : 'peer'
    const selected = Array.isArray(vote.selectedOptions) ? vote.selectedOptions.filter((x): x is Uint8Array => x instanceof Uint8Array) : []
    const ts = toNumber(u.senderTimestampMs)
    const prev = latest.get(voter)
    if (!prev || ts >= prev.ts) latest.set(voter, { selected, ts })
  }
  return [...latest].map(([voter, v]) => ({
    type: 'poll-vote' as const,
    peer,
    pollId,
    voter,
    options: matchVote(options, v.selected),
    ts: v.ts
  }))
}

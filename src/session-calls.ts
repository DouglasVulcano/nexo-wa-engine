import { randomBytes } from 'node:crypto'
import { contactContent, locationContent, mediaContent, pollContent, quotedFor, reactContent } from './outgoing'
import { PollStore, type DecryptVote } from './polls'
import type { EngineCalls, EngineEvent } from './protocol'
import { RpcError } from './rpc'
import type { WaSocket } from './lib-types'

/**
 * Outgoing messages of a session, split from `session.ts`: text, media, and the two small memories
 * that go with sending (what was sent, for Baileys' retry `getMessage`; which address each message
 * lives on, so read receipts and deletes use the right chat id, `@lid` or phone).
 */

const SENT_MEMORY = 200
const ARRIVED_MEMORY = 2000
/** Largest media the engine will upload (the app caps lower per kind). */
const MAX_UPLOAD_BYTES = 70 * 1024 * 1024
const noop = (): void => undefined

export interface CallsContext {
  live(): WaSocket
  jidOf(to: EngineCalls['sendText']['args']['to']): string
  wait(ms: number): Promise<void>
  now(): number
  downloadMedia(ref: EngineCalls['downloadMedia']['args']['ref'], maxBytes: number): Promise<Uint8Array>
  /** Who we are logged in as (poll vote decryption). */
  own(): { jid: string | null; lid: string | null }
  decryptVote: DecryptVote
  emit(e: EngineEvent): void
}

export class SessionCalls {
  private readonly sent = new Map<string, unknown>()
  private readonly arrivedOn = new Map<string, string>()
  private online = false
  /** Polls and their votes (protocol 2); also read by the data events. */
  readonly polls: PollStore

  constructor(private readonly ctx: CallsContext) {
    this.polls = new PollStore({ decrypt: ctx.decryptVote, own: () => ctx.own(), now: () => ctx.now() })
  }

  /** Content of a message we sent, for Baileys' retry requests. */
  sentContent(id: string): unknown {
    return this.sent.get(id)
  }

  /** The chat address a message id was seen on. */
  addressOf(id: string): string | undefined {
    return this.arrivedOn.get(id)
  }

  /** A new socket always starts offline. */
  resetOnline(): void {
    this.online = false
  }

  noteChat(id: string, jid: string): void {
    this.arrivedOn.set(id, jid)
    if (this.arrivedOn.size > ARRIVED_MEMORY) this.arrivedOn.delete(this.arrivedOn.keys().next().value as string)
  }

  private remember(id: string, content: unknown): void {
    this.sent.set(id, content)
    if (this.sent.size > SENT_MEMORY) this.sent.delete(this.sent.keys().next().value as string)
  }

  private result(res: { key?: { id?: string | null }; messageTimestamp?: unknown } | undefined, fallbackId: string): { id: string; ts: number } {
    const ts = res?.messageTimestamp ? Number(res.messageTimestamp) * 1000 : this.ctx.now()
    return { id: res?.key?.id ?? fallbackId, ts: Number.isFinite(ts) && ts > 0 ? ts : this.ctx.now() }
  }

  async sendText(args: EngineCalls['sendText']['args']): Promise<EngineCalls['sendText']['ret']> {
    const sock = this.ctx.live()
    const jid = this.ctx.jidOf(args.to)
    const { text, options } = args
    if (options.composingMs && options.composingMs > 0) {
      await sock.sendPresenceUpdate('composing', jid)
      await this.ctx.wait(options.composingMs)
    }
    const quoted = quotedFor(jid, options.quoted)
    this.remember(options.messageId, { conversation: text })
    this.noteChat(options.messageId, jid)
    const res = await sock.sendMessage(jid, { text }, { messageId: options.messageId, ...(quoted ? { quoted } : {}) })
    if (options.composingMs) await sock.sendPresenceUpdate('paused', jid).catch(noop)
    return this.result(res, options.messageId)
  }

  async sendMedia(args: EngineCalls['sendMedia']['args']): Promise<EngineCalls['sendMedia']['ret']> {
    const sock = this.ctx.live()
    const jid = this.ctx.jidOf(args.to)
    if (args.data.length === 0 || args.data.length > MAX_UPLOAD_BYTES) throw new RpcError('too-large', 'Arquivo fora do tamanho permitido.')
    const content = mediaContent(args, Buffer.from(args.data))
    const quoted = quotedFor(jid, args.quoted)
    if (args.composingMs && args.composingMs > 0) {
      await sock.sendPresenceUpdate(args.kind === 'voice' ? 'recording' : 'composing', jid)
      await this.ctx.wait(args.composingMs)
    }
    this.noteChat(args.messageId, jid)
    const res = await sock.sendMessage(jid, content, { messageId: args.messageId, ...(quoted ? { quoted } : {}) })
    if (args.composingMs) await sock.sendPresenceUpdate('paused', jid).catch(noop)
    return this.result(res, args.messageId)
  }

  /** Sends a built content and remembers what went out (Baileys' retries need the exact message). */
  private async deliver(to: EngineCalls['sendText']['args']['to'], content: Record<string, unknown>, messageId: string): Promise<{ id: string; ts: number }> {
    const sock = this.ctx.live()
    const jid = this.ctx.jidOf(to)
    this.noteChat(messageId, jid)
    const res = await sock.sendMessage(jid, content, { messageId })
    if (res?.message) this.remember(messageId, res.message)
    return this.result(res, messageId)
  }

  async sendPoll(args: EngineCalls['sendPoll']['args']): Promise<EngineCalls['sendPoll']['ret']> {
    const secret = randomBytes(32)
    const content = pollContent(args, secret)
    const sent = await this.deliver(args.to, content, args.messageId)
    const b64 = secret.toString('base64')
    this.polls.add(sent.id, { peer: args.to, fromMe: true, options: args.options, secret: b64 })
    return { ...sent, secret: b64 }
  }

  sendLocation(args: EngineCalls['sendLocation']['args']): Promise<EngineCalls['sendLocation']['ret']> {
    return this.deliver(args.to, locationContent(args), args.messageId)
  }

  sendContact(args: EngineCalls['sendContact']['args']): Promise<EngineCalls['sendContact']['ret']> {
    return this.deliver(args.to, contactContent(args), args.messageId)
  }

  async react(args: EngineCalls['react']['args']): Promise<void> {
    const sock = this.ctx.live()
    // The reaction names the message on the chat address it travelled on (`@lid` or phone).
    const jid = this.addressOf(args.messageId) ?? this.ctx.jidOf(args.to)
    await sock.sendMessage(jid, reactContent(args, jid))
  }

  /** Adds the app's stored polls (no socket needed) and emits the votes that were waiting for them. */
  pollSecrets(args: EngineCalls['pollSecrets']['args']): EngineCalls['pollSecrets']['ret'] {
    const polls = Array.isArray(args?.polls) ? args.polls.slice(0, 1000) : []
    let accepted = 0
    for (const p of polls) {
      const r = p && typeof p === 'object' ? this.polls.add(p.id, p) : false
      if (r === false) continue
      accepted++
      for (const e of r) this.ctx.emit(e)
    }
    return { accepted }
  }

  async downloadMedia(args: EngineCalls['downloadMedia']['args']): Promise<EngineCalls['downloadMedia']['ret']> {
    this.ctx.live()
    try {
      return { data: await this.ctx.downloadMedia(args.ref, args.maxBytes) }
    } catch (e) {
      if (e instanceof RpcError) throw e
      // The CDN answers 404/410 once the media is gone; any other failure is a plain failure.
      const status = Number((e as { output?: { statusCode?: number } }).output?.statusCode ?? 0)
      throw new RpcError(status === 404 || status === 410 ? 'expired' : 'failed', 'Não foi possível baixar a mídia.')
    }
  }

  async revoke(args: EngineCalls['revoke']['args']): Promise<void> {
    const jid = this.addressOf(args.messageId) ?? this.ctx.jidOf(args.to)
    await this.ctx.live().sendMessage(jid, { delete: { remoteJid: jid, fromMe: true, id: args.messageId } })
  }

  async presence(args: EngineCalls['presence']['args']): Promise<void> {
    await this.ctx.live().sendPresenceUpdate(args.presence, this.ctx.jidOf(args.to))
  }

  async subscribe(args: EngineCalls['subscribe']['args']): Promise<void> {
    await this.ctx.live().presenceSubscribe(this.ctx.jidOf(args.to))
  }

  /** Presence is only delivered while we are `available`, but being available mutes the phone: the app decides when. */
  async setOnline(args: EngineCalls['online']['args']): Promise<void> {
    const sock = this.ctx.live()
    if (this.online === args.online) return
    this.online = args.online
    await sock.sendPresenceUpdate(args.online ? 'available' : 'unavailable')
  }

  async markRead(args: EngineCalls['markRead']['args']): Promise<void> {
    const jid = this.ctx.jidOf(args.to)
    if (args.ids.length === 0) return
    // Answer on the address each message arrived on (an @lid chat is not its phone JID).
    await this.ctx.live().readMessages(args.ids.map((id) => ({ remoteJid: this.addressOf(id) ?? jid, id, fromMe: false })))
  }

  async lookup(args: EngineCalls['lookup']['args']): Promise<EngineCalls['lookup']['ret']> {
    const sock = this.ctx.live()
    const found = (await sock.onWhatsApp(args.phone))?.find((r) => r.exists)
    if (!found) return { exists: false, jid: null, lid: null }
    const lid = await sock.lidForPn?.(found.jid).catch(() => null)
    return { exists: true, jid: found.jid, lid: lid ?? null }
  }

  async profilePic(args: EngineCalls['profilePic']['args']): Promise<string | null> {
    try {
      return (await this.ctx.live().profilePictureUrl(this.ctx.jidOf(args.to), 'preview')) ?? null
    } catch {
      return null // no picture, privacy setting or rate limit: all mean "none"
    }
  }
}

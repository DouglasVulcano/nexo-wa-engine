import { pollProblem, VCARD_MAX } from './normalize-rich'
import type { EngineCalls, Quoted } from './protocol'
import { RpcError } from './rpc'

/** Baileys content of each outgoing call, validated here (the app validates first; this is the last guard). Pure. */

type Content = Record<string, unknown>
const LOCATION_TEXT_MAX = 512

/** What Baileys needs to show a reply: the quoted key and a preview of its text. */
export function quotedFor(jid: string, q: Quoted | undefined): { key: Content; message: Content } | undefined {
  if (!q || typeof q.id !== 'string' || !q.id) return undefined
  return { key: { remoteJid: jid, id: q.id, fromMe: q.fromMe === true }, message: { conversation: String(q.preview ?? '') } }
}

export function mediaContent(args: EngineCalls['sendMedia']['args'], data: Buffer): Content {
  const caption = args.caption ? { caption: args.caption } : {}
  const thumb = args.thumbnail ? Buffer.from(args.thumbnail).toString('base64') : undefined
  switch (args.kind) {
    case 'image':
      return { image: data, mimetype: args.mime, ...caption, ...(thumb ? { jpegThumbnail: thumb } : {}) }
    case 'video':
      // Always set: with no thumbnail Baileys would shell out to ffmpeg to make one.
      return { video: data, mimetype: args.mime, ...caption, jpegThumbnail: thumb ?? '' }
    case 'document':
      return { document: data, mimetype: args.mime, fileName: args.fileName ?? 'arquivo', ...caption }
    case 'audio':
    case 'voice':
      return { audio: data, mimetype: args.kind === 'voice' ? 'audio/ogg; codecs=opus' : args.mime, ptt: args.kind === 'voice' }
    default:
      throw new RpcError('bad-request', 'Tipo de mídia desconhecido.')
  }
}

export function pollContent(args: EngineCalls['sendPoll']['args'], secret: Uint8Array): Content {
  const problem = pollProblem(args.name, args.options, args.selectable)
  if (problem) throw new RpcError('bad-request', problem)
  return { poll: { name: args.name, values: args.options, selectableCount: args.selectable, messageSecret: secret } }
}

const optText = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.slice(0, LOCATION_TEXT_MAX) : undefined)

export function locationContent(args: EngineCalls['sendLocation']['args']): Content {
  const { lat, lng } = args
  if (typeof lat !== 'number' || typeof lng !== 'number' || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    throw new RpcError('bad-request', 'Coordenadas inválidas.')
  }
  const name = optText(args.name)
  const address = optText(args.address)
  return { location: { degreesLatitude: lat, degreesLongitude: lng, ...(name ? { name } : {}), ...(address ? { address } : {}) } }
}

export function contactContent(args: EngineCalls['sendContact']['args']): Content {
  const name = typeof args.displayName === 'string' ? args.displayName.trim() : ''
  const vcard = typeof args.vcard === 'string' ? args.vcard : ''
  if (!name || name.length > 100) throw new RpcError('bad-request', 'Nome do contato vazio ou longo demais.')
  if (!/^BEGIN:VCARD\r?\n/i.test(vcard) || Buffer.byteLength(vcard) > VCARD_MAX) throw new RpcError('bad-request', 'vCard inválido.')
  return { contacts: { displayName: name, contacts: [{ displayName: name, vcard }] } }
}

export function reactContent(args: EngineCalls['react']['args'], targetJid: string): Content {
  if (typeof args.messageId !== 'string' || !args.messageId) throw new RpcError('bad-request', 'Mensagem sem id.')
  const emoji = typeof args.emoji === 'string' ? args.emoji : ''
  if (emoji.length > 32 || /[\r\n]/.test(emoji)) throw new RpcError('bad-request', 'Reação inválida.')
  return { react: { text: emoji, key: { remoteJid: targetJid, id: args.messageId, fromMe: args.fromMe === true } } }
}

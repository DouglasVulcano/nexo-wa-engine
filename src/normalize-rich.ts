import { createHash } from 'node:crypto'
import type { ContactCard, LocationInfo, PollInfo } from './protocol'

/**
 * Protocol 2 content: polls, locations, contact cards and poll vote matching. Pure, on
 * structural shapes like `normalize.ts`, and bounded: every field that leaves is capped.
 */

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)

export const POLL_NAME_MAX = 255
export const POLL_OPTION_MAX = 255
export const POLL_OPTIONS_MAX = 12
const LOCATION_NAME_MAX = 255
const LOCATION_ADDRESS_MAX = 512
const CARD_NAME_MAX = 100
const CARDS_MAX = 10
const PHONES_MAX = 5
/** vCards past this are not parsed (names and phones sit at the top of any real card). */
export const VCARD_MAX = 8 * 1024
const EMOJI_MAX = 32

/** Control, bidi and zero-width characters are stripped from names shown to people and agents. */
const UNSAFE = /[\u0000-\u0008\u000b-\u001f\u007f​-‏‪-‮⁦-⁩﻿]/g

export function clean(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null
  const s = v.replace(UNSAFE, '').trim()
  return s ? s.slice(0, max) : null
}

export const toB64 = (v: unknown): string | null => {
  if (typeof v === 'string') return v || null
  if (v instanceof Uint8Array) return v.length ? Buffer.from(v).toString('base64') : null
  return null
}

const POLL_KEYS = ['pollCreationMessage', 'pollCreationMessageV2', 'pollCreationMessageV3'] as const

/** The poll creation of a content, if any. `secret` comes from `messageContextInfo` (on the content or its envelope). */
export function pollOf(c: Obj, envelope?: unknown): PollInfo | null {
  const key = POLL_KEYS.find((k) => isObj(c[k]))
  if (!key) return null
  const p = c[key] as Obj
  const name = clean(p.name, POLL_NAME_MAX)
  if (!name) return null
  const options = (Array.isArray(p.options) ? p.options : [])
    .slice(0, POLL_OPTIONS_MAX)
    .map((o) => (isObj(o) && typeof o.optionName === 'string' ? o.optionName.slice(0, POLL_OPTION_MAX) : ''))
  if (options.length === 0) return null
  const n = Number(p.selectableOptionsCount)
  const selectable = Number.isInteger(n) && n > 0 && n <= options.length ? n : 0
  return { name, options, selectable, secret: secretOf(c) ?? secretOf(envelope) }
}

function secretOf(m: unknown): string | null {
  if (!isObj(m) || !isObj(m.messageContextInfo)) return null
  const s = toB64(m.messageContextInfo.messageSecret)
  return s && Buffer.from(s, 'base64').length === 32 ? s : null
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)

/** A location or a live location; null when the coordinates are missing or out of range. */
export function locationOf(c: Obj): LocationInfo | null {
  const m = isObj(c.locationMessage) ? c.locationMessage : isObj(c.liveLocationMessage) ? c.liveLocationMessage : null
  if (!m) return null
  const lat = num(m.degreesLatitude)
  const lng = num(m.degreesLongitude)
  if (lat === null || lng === null || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null
  return { lat, lng, name: clean(m.name, LOCATION_NAME_MAX), address: clean(m.address, LOCATION_ADDRESS_MAX) }
}

/** Unfolds vCard continuation lines and reads the TEL entries (`waid` first), digits only. */
export function vcardPhones(vcard: string): string[] {
  const lines = vcard.slice(0, VCARD_MAX).replace(/\r\n[ \t]/g, '').split(/\r?\n/)
  const phones: string[] = []
  for (const line of lines) {
    if (!/^(item\d+\.)?TEL[;:]/i.test(line)) continue
    const waid = /waid=(\d{5,20})/i.exec(line)?.[1]
    const value = line.slice(line.indexOf(':') + 1).replace(/\D/g, '')
    const phone = waid ?? (value.length >= 5 && value.length <= 20 ? value : null)
    if (phone && !phones.includes(phone)) phones.push(phone)
    if (phones.length >= PHONES_MAX) break
  }
  return phones
}

function cardOf(m: unknown): ContactCard | null {
  if (!isObj(m)) return null
  const vcard = typeof m.vcard === 'string' ? m.vcard : ''
  const fn = /^FN[;:](?:[^:\r\n]*:)?(.*)$/im.exec(vcard.slice(0, VCARD_MAX))?.[1]
  const name = clean(m.displayName, CARD_NAME_MAX) ?? clean(fn, CARD_NAME_MAX)
  const phones = vcardPhones(vcard)
  return name || phones.length ? { name, phones } : null
}

/** One card (`contactMessage`) or several (`contactsArrayMessage`), at most 10. */
export function contactsOf(c: Obj): ContactCard[] | null {
  if (isObj(c.contactMessage)) {
    const card = cardOf(c.contactMessage)
    return card ? [card] : null
  }
  if (isObj(c.contactsArrayMessage)) {
    const list = Array.isArray(c.contactsArrayMessage.contacts) ? c.contactsArrayMessage.contacts : []
    const cards = list.slice(0, CARDS_MAX).map(cardOf).filter((x): x is ContactCard => x !== null)
    return cards.length ? cards : null
  }
  return null
}

/** A reaction emoji: '' removes, anything else is bounded and stripped. */
export const emojiOf = (v: unknown): string => (typeof v === 'string' ? v.replace(UNSAFE, '').slice(0, EMOJI_MAX) : '')

const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex')
export const optionHash = (name: string): string => createHash('sha256').update(name).digest('hex')

/** A decrypted vote carries SHA-256 hashes of option names: map them back, in the poll's order. */
export function matchVote(options: string[], selected: Uint8Array[]): string[] {
  const picked = new Set(selected.map(hex))
  return options.filter((o, i) => picked.has(optionHash(o)) && options.indexOf(o) === i)
}

/** Validation of an outgoing poll (also refused by WhatsApp clients otherwise). */
export function pollProblem(name: string, options: string[], selectable: number): string | null {
  if (!clean(name, POLL_NAME_MAX) || name.length > POLL_NAME_MAX) return 'Pergunta da enquete vazia ou longa demais.'
  if (!Array.isArray(options) || options.length < 2 || options.length > POLL_OPTIONS_MAX) return 'A enquete precisa de 2 a 12 opções.'
  if (options.some((o) => typeof o !== 'string' || !o.trim() || o.length > POLL_OPTION_MAX)) return 'Opção vazia ou longa demais.'
  if (new Set(options).size !== options.length) return 'As opções da enquete precisam ser diferentes.'
  if (!Number.isInteger(selectable) || selectable < 0 || selectable > options.length) return 'Número de escolhas inválido.'
  return null
}

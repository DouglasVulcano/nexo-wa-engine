/**
 * A message this account sends from another device (phone, WhatsApp Web) reaches this companion
 * as `{ deviceSentMessage: { destinationJid, message }, messageContextInfo }`: the poll's
 * `messageSecret` rides on the wrapper, not on the inner message. Baileys (7.0.0-rc14,
 * `decode-wa-message.js`) keeps only `deviceSentMessage.message` and drops the wrapper, so the
 * secret never reaches `messages.upsert` and the votes of that poll can never be read. Its decode
 * of `proto.Message` is the one place both halves are still together: the hook below copies the
 * secret onto the inner message there.
 */

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)

const hasSecret = (ctx: unknown): boolean => {
  const s = isObj(ctx) ? ctx.messageSecret : null
  return (s instanceof Uint8Array && s.length > 0) || (typeof s === 'string' && s.length > 0)
}

/** Copies the wrapper's `messageSecret` onto the inner message of a `deviceSentMessage`; an inner secret wins. */
export function liftDeviceSentSecret(m: unknown): void {
  if (!isObj(m) || !isObj(m.deviceSentMessage) || !isObj(m.messageContextInfo)) return
  const inner = m.deviceSentMessage.message
  if (!isObj(inner) || !hasSecret(m.messageContextInfo) || hasSecret(inner.messageContextInfo)) return
  const secret = m.messageContextInfo.messageSecret
  if (isObj(inner.messageContextInfo)) inner.messageContextInfo.messageSecret = secret
  else inner.messageContextInfo = { messageSecret: secret }
}

interface Decoder {
  decode: (...args: unknown[]) => unknown
}

const HOOKED = Symbol.for('nexo.wa.deviceSentSecret')

/** Wraps `proto.Message.decode` once (Baileys reads it from the shared `proto` on every call). */
export function keepDeviceSentSecrets(message: Decoder): void {
  const original = message.decode as Decoder['decode'] & { [HOOKED]?: true }
  if (typeof original !== 'function' || original[HOOKED]) return
  const hooked = function (this: unknown, ...args: unknown[]): unknown {
    const m = original.apply(this, args)
    liftDeviceSentSecret(m)
    return m
  } as Decoder['decode'] & { [HOOKED]?: true }
  hooked[HOOKED] = true
  message.decode = hooked
}

# nexo-wa-engine

WhatsApp engine for [Nexo](https://nexofordev.com). It wraps [Baileys](https://github.com/WhiskeySockets/Baileys) (pinned) and runs as an Electron `utilityProcess`, talking to Nexo only through the versioned message protocol below.

Copyright (C) 2026 Douglas Vulcano.

**License: GPL-3.0-only.** The bundle includes `libsignal` (GPL-3.0). Nexo itself is proprietary and does not contain this code: the app downloads the release asset of this repository on first use and starts it as a separate process. The full license text is in [LICENSE](LICENSE); third-party notices (every bundled dependency and its license text) are in `THIRD_PARTY_LICENSES.txt` inside each release.

Baileys 7.0.0-rc14 leaves two things undone that make the server hold every later message until the connection is remade, so since 1.1.2 the engine does them itself (`stream-flow.ts`): it acks the contacts' stories that arrive as a top-level `<status>` stanza (dropped unread: no read receipt, nothing sent to the app; upstream [PR #2958](https://github.com/WhiskeySockets/Baileys/pull/2958)), and it asks for the offline batches after the first one until the server's end marker ([PR #3014](https://github.com/WhiskeySockets/Baileys/pull/3014)). Both go away with a library version that carries the fixes.

This is an unofficial client of the WhatsApp Web protocol. It can break when WhatsApp changes the protocol and the linked number can be restricted; use is meant for 1:1 conversations with people who already talk to you. Using an unofficial client may violate the WhatsApp Terms of Service. This project is not affiliated with, sponsored or endorsed by WhatsApp or Meta; WhatsApp is a trademark of Meta Platforms, Inc.

## Build

```
npm install
npm run build      # dist/wa-baileys.mjs + dist/manifest.json
npm run typecheck
npm run pack       # dist/wa-baileys-<version>.tgz, prints size and SHA-256
```

The bundle is one ESM file with every dependency inlined and Node built-ins only (no native modules; `sharp` and `@img/*` are not installed, see `.npmrc`). Release asset name: `wa-baileys-<version>.tgz`, URL `https://github.com/DouglasVulcano/nexo-wa-engine/releases/download/v<version>/wa-baileys-<version>.tgz`.

Archive root: `manifest.json`, `wa-baileys.mjs`, `wa-baileys.mjs.LEGAL.txt`, `THIRD_PARTY_LICENSES.txt`, `LICENSE`, `README.md`.

`manifest.json`: `{ "engine": "wa-baileys", "version", "protocol", "baileys", "entry" }`. The app starts `entry` only if `protocol` equals its own.

## Protocol (version 2)

The app forks `entry` with `utilityProcess.fork` and exchanges JSON messages over the process port. The engine never imports from the app and has no database, vault or listener: it talks to WhatsApp servers and to the app only. The authoritative types are in [`src/protocol.ts`](src/protocol.ts); any incompatible change bumps `PROTOCOL_VERSION`.

Wire messages (`WireMessage`):

| `t` | direction | payload |
| --- | --- | --- |
| `ready` | engine to app, once at boot | `protocol`, `engine`, `version` |
| `call` | both ways | `rid`, `method`, `args` |
| `ret` | answer to a `call` | `rid`, `ok: true, value` or `ok: false, code, message` |
| `event` | engine to app | one `EngineEvent` |

Calls the app makes (`EngineCalls`): `start({pairingPhone?})`, `stop`, `logout`, `sendText({to, text, options})`, `sendMedia({to, kind, data, mime, fileName, caption, thumbnail, messageId, composingMs?, quoted?})` (kind `image | video | document | audio | voice`), `downloadMedia({ref, maxBytes})`, `revoke({to, messageId})`, `presence({to, presence})`, `subscribe({to})`, `online({online})`, `pairingCode({phone})`, `markRead({to, ids})`, `lookup({phone})`, `profilePic({to})`. Calls fail with code `not-connected` until the socket is open, and with `bad-request` when the arguments are invalid.

Added in protocol 2 (engine 1.1.0):

| Call | Args | Returns |
| --- | --- | --- |
| `sendPoll` | `to, name, options: string[], selectable, messageId` (2 to 12 distinct options, at most 255 chars each; `selectable` 0 = any number, else 1..options) | `{ id, ts, secret }` |
| `sendLocation` | `to, lat, lng, name?, address?, messageId` | `{ id, ts }` |
| `sendContact` | `to, displayName, vcard, messageId` (vCard built by the app, at most 8 KB) | `{ id, ts }` |
| `react` | `to, messageId, fromMe, emoji` (empty emoji removes the reaction) | `null` |
| `pollSecrets` | `polls: StoredPoll[]` (`{ id, peer, fromMe, options, secret }`, at most 1000 per call) | `{ accepted }` |

Video is sent with the app's thumbnail (never generated here: with none Baileys would run `ffmpeg`). `quoted` on `sendMedia` makes a reply with media.

**Poll secrets.** A poll's votes are encrypted with its 32-byte `messageSecret`. The engine has no database, so it keeps polls (id, chat, options, secret) in a bounded in-memory map (1000) and hands every secret to the app: `sendPoll` returns it, and a received poll carries it in `message.poll.secret`. A poll this account creates on another device (phone, WhatsApp Web) arrives inside a `deviceSentMessage` whose wrapper holds the secret; Baileys drops that wrapper, so since 1.1.1 the engine wraps `proto.Message.decode` to copy the secret onto the inner message (`device-sent.ts`), and it also reads the `messageSecret` a history sync keeps on the message info. The app stores it with the message and, after each engine start, passes the polls still worth following back with `pollSecrets` (it works before `start`, so call it first). A vote for a poll the engine does not know yet waits in a small queue (200 votes, 15 minutes) and is decrypted when `pollSecrets` supplies the poll. A vote counts only in the chat its poll lives in. Votes are decrypted with Baileys' `decryptPollVote` (the address pair, phone or LID, is tried until AES-GCM accepts) and mapped from SHA-256 hashes back to option names; an option name longer than 255 characters cannot be matched.

Calls the engine makes (`AppCalls`), to persist the Signal session that the app encrypts and stores: `auth:get({scope, names})`, `auth:set({entries})`, `auth:clear`, `auth:paired({paired})`. Values are opaque strings.

Events (`EngineEvent`): `connection` (status `starting | qr | connecting | connected | reconnecting | closed | logged-out | error`, own number, attempt, error; since 1.1.2 an optional `close` on the event that follows a close: time, ms open, close code, the action taken, for a `stream:error` the tag of its first child and its `code` attribute, and the counts of `status` acks and `offline_batch` requests, never a jid, id, text or error message), `qr` (raw QR string or pairing code, expiry), `message`, `status` (ticks), `delete`, `presence`, `identity` (PN to LID), `contact-update`, `sync`, and since protocol 2:

- `reaction { peer, messageId, fromMe, emoji, by: 'me' | 'peer', ts }`: `messageId` is the message reacted to (`fromMe`: ours); an empty `emoji` removes the reaction.
- `poll-vote { peer, pollId, voter: 'me' | 'peer', options: string[], ts }`: the voter's current choice (replaces the previous one; empty = withdrawn). Also emitted for the votes a history sync carries on a poll.

Messages are normalized (kind, text, media metadata, quote, status); raw WhatsApp payloads never leave the engine. Kinds since protocol 2 add `poll` (`message.poll`: `name, options, selectable, secret`), `location` (`message.location`: `lat, lng, name, address`; coordinates in range or the message is `other`) and `contact` (`message.contacts`: up to 10 cards of `name, phones`, phones parsed from the vCard's TEL lines, `waid` first; the raw vCard never leaves). `text` carries the question, the place name or the first card's name. Every field is bounded (question and options 255 characters, 12 options, names 100 to 512, emoji 32) and names are stripped of control, bidi and zero-width characters (poll options are kept as written: votes match them by hash). Addresses are `{ jid, lid, phone }` with any field possibly null.

Message content is never logged: the Baileys logger is silent and the app forks the process without stdio.

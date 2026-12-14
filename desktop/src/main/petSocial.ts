import http from 'node:http'
import https from 'node:https'
import { getStore } from './store'
import { getCookieHeaderForUrl } from './clientLog'
import {
  decryptPrivateKey, getIdentity, randomNonce, signEnvelope, shortIdOf,
} from './petIdentity'
import {
  advanceLastSeen, buildEnvelope, canonicalEnvelope, filterFriendMessages,
  isNewMessage, messageBubble, parseHandle,
} from './petSocialPolicy'
import type { PetFriend, SocialEnvelope, SocialMessage } from './petSocialPolicy'

/**
 * Main-process orchestration for cross-user pet social. Holds the private key
 * (via petIdentity), signs deliveries, polls each own-server mailbox, and
 * surfaces only whitelisted messages. NEVER imports into the renderer bridge —
 * the pet page learns about a message solely through a toast IPC event.
 */

const REQUEST_TIMEOUT_MS = 10_000
const MAIL_PATH = '/api/pet/mail'
const INBOX_PATH = '/api/pet/inbox'

type OnMessage = (bubble: string, from: string) => void

function baseUrl(serverUrl: string): string {
  return serverUrl.replace(/\/+$/, '')
}

/** A minimal JSON request with an optional Cookie header. */
function requestJSON(
  method: 'GET' | 'POST', url: string, cookie: string | undefined, body?: string,
): Promise<{ status: number; data: unknown }> {
  return new Promise((resolve) => {
    const lib = url.startsWith('https:') ? https : http
    const headers: Record<string, string> = { Accept: 'application/json' }
    if (cookie) headers.Cookie = cookie
    if (body) headers['Content-Type'] = 'application/json'
    let settled = false
    const finish = (v: { status: number; data: unknown }): void => {
      if (!settled) { settled = true; resolve(v) }
    }
    const req = lib.request(url, { method, headers, rejectUnauthorized: false }, (res) => {
      const chunks: Buffer[] = []
      let size = 0
      res.on('data', (c: Buffer) => {
        size += c.length
        if (size > 1_000_000) { req.destroy(); finish({ status: res.statusCode ?? 0, data: null }); return }
        chunks.push(c)
      })
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        try { finish({ status: res.statusCode ?? 0, data: text ? JSON.parse(text) : null }) }
        catch { finish({ status: res.statusCode ?? 0, data: null }) }
      })
      res.on('error', () => finish({ status: res.statusCode ?? 0, data: null }))
    })
    req.setTimeout(REQUEST_TIMEOUT_MS, () => { req.destroy(); finish({ status: 0, data: null }) })
    req.on('error', () => finish({ status: 0, data: null }))
    if (body) req.write(body)
    req.end()
  })
}

// ── friends (store-backed) ──────────────────────────────────────────────────

export function listFriends(): PetFriend[] {
  return getStore().get('petFriends') ?? []
}

function saveFriends(friends: PetFriend[]): void {
  getStore().set('petFriends', friends)
}

/** Add a friend by handle + pinned public key. Refuses duplicates and self. */
export function addFriend(handle: string, publicKey: string, nickname: string): boolean {
  const parsed = parseHandle(handle)
  if (!parsed || !publicKey) return false
  const own = getIdentity()
  if (own?.handle === handle) return false
  const friends = listFriends()
  if (friends.some((f) => f.handle === handle)) return false
  friends.push({ handle, serverUrl: baseUrl(parsed.serverUrl), publicKey, nickname: nickname || parsed.name, lastSeen: 0 })
  saveFriends(friends)
  return true
}

export function removeFriend(handle: string): void {
  saveFriends(listFriends().filter((f) => f.handle !== handle))
}

// ── own handles to poll ─────────────────────────────────────────────────────

export function ownHandles(): string[] {
  return getStore().get('petSocialHandles') ?? []
}

/** Register the current server as one of our mailbox servers. */
export function registerOwnServer(): string | null {
  const own = getIdentity()
  if (!own) return null
  const url = getStore().get('serverUrl')
  if (!url) return null
  const list = ownHandles()
  if (!list.includes(url)) {
    list.push(url)
    getStore().set('petSocialHandles', list)
  }
  return own.handle
}

// ── sending ─────────────────────────────────────────────────────────────────

export type SendKind = 'like' | 'note'

/** Sign and POST one envelope to a friend's server. Returns success. */
export async function sendMessage(friend: PetFriend, kind: SendKind, text?: string): Promise<boolean> {
  const own = getIdentity()
  if (!own) return false
  const privatePem = decryptPrivateKey(own)
  if (!privatePem) return false
  const unsigned = buildEnvelope(own.handle, friend.handle, kind,
    kind === 'like' ? { emoji: '♥' } : { text: (text || '').slice(0, 140) },
    Date.now(), randomNonce())
  const sig = signEnvelope(canonicalEnvelope(unsigned), privatePem)
  const envelope: SocialEnvelope = { ...unsigned, sig, publicKey: own.publicKey }
  const res = await requestJSON('POST', baseUrl(friend.serverUrl) + MAIL_PATH, undefined, JSON.stringify(envelope))
  return res.status >= 200 && res.status < 300
}

// ── receiving ───────────────────────────────────────────────────────────────

function parseMessages(data: unknown): SocialMessage[] {
  if (!data || typeof data !== 'object') return []
  const arr = (data as { messages?: unknown }).messages
  if (!Array.isArray(arr)) return []
  return arr.filter((m): m is SocialMessage => {
    if (!m || typeof m !== 'object') return false
    const v = m as Record<string, unknown>
    return typeof v.id === 'number' && typeof v.from === 'string'
      && typeof v.publicKey === 'string' && typeof v.type === 'string'
  }) as SocialMessage[]
}

/**
 * Poll every own-server mailbox once, surface NEW messages from known friends
 * via `onMessage`, and advance each friend's lastSeen. Returns the count shown.
 */
export async function pollInbox(onMessage: OnMessage): Promise<number> {
  const friends = listFriends()
  const own = getIdentity()
  if (friends.length === 0 || !own) return 0
  let shown = 0
  for (const url of ownHandles()) {
    // Deliveries are stored on OUR server under OUR handle. GET /pet/inbox is
    // authenticated, so read this server's session cookie from the main-process
    // cookie jar (the renderer never sees it).
    const cookie = await getCookieHeaderForUrl(baseUrl(url) + INBOX_PATH)
    // Fetch the whole mailbox once, then filter senders against the whitelist.
    const query = `${baseUrl(url)}${INBOX_PATH}?handle=${encodeURIComponent(own.handle)}`
    const res = await requestJSON('GET', query, cookie)
    if (res.status !== 200) continue
    const all = parseMessages(res.data)
    const fresh = filterFriendMessages(all, friends).filter((m) =>
      friends.some((f) => f.handle === m.from && isNewMessage(m, f)))
    for (const m of fresh) onMessage(messageBubble(m), m.from)
    shown += fresh.length
    if (fresh.length) {
      saveFriends(listFriends().map((f) =>
        advanceLastSeen(f, fresh.filter((m) => m.from === f.handle))))
    }
  }
  return shown
}

/** Public identity snapshot for UI display (never includes private material). */
export function socialIdentity() {
  const own = getIdentity()
  return own ? { handle: own.handle, shortId: shortIdOf(own.publicKey), publicKey: own.publicKey } : null
}

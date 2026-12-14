/**
 * Pure rules for pet social orchestration — no Electron or network imports so
 * it can be unit-tested. The main-process module (petSocial.ts) owns keys,
 * storage and HTTP; this module only shapes messages and filters them.
 */

export interface PetFriend {
  /** Full handle: name@normalizedServerUrl. */
  handle: string
  /** Base URL to POST deliveries to. */
  serverUrl: string
  /** Friend's Ed25519 public key (SPKI DER, base64). */
  publicKey: string
  nickname: string
  /** Last seen message id, for incremental pulls from this friend. */
  lastSeen: number
}

export interface SocialMessage {
  id: number
  from: string
  publicKey: string
  type: string
  payload: string
  nonce: string
  ts: number
}

export interface SocialEnvelope {
  version: number
  from: string
  to: string
  type: 'like' | 'note'
  payload: unknown
  ts: number
  nonce: string
  sig: string
  publicKey: string
}

export const SOCIAL_VERSION = 1

/** Fixed key order — MUST match petsocial.Bytes (Go) and petIdentity.signingBytes (JS). */
export function canonicalEnvelope(e: Omit<SocialEnvelope, 'sig' | 'publicKey'>): Record<string, unknown> {
  return {
    version: e.version,
    from: e.from,
    to: e.to,
    type: e.type,
    payload: e.payload,
    ts: e.ts,
    nonce: e.nonce,
  }
}

/** Build a fresh unsigned envelope ready to be signed by petIdentity. */
export function buildEnvelope(
  from: string, to: string, type: 'like' | 'note', payload: unknown,
  now: number, nonce: string,
): Omit<SocialEnvelope, 'sig' | 'publicKey'> {
  return { version: SOCIAL_VERSION, from, to, type, payload, ts: now, nonce }
}

/** Only messages from known friends (handle + pinned key) are surfaced. */
export function filterFriendMessages(messages: SocialMessage[], friends: PetFriend[]): SocialMessage[] {
  const byHandle = new Map(friends.map((f) => [f.handle, f]))
  return messages.filter((m) => {
    const f = byHandle.get(m.from)
    // Key must match the pinned one — a valid signature from a changed key is
    // still rejected here (defence in depth with the server-side pin).
    return !!f && f.publicKey === m.publicKey
  })
}

/** A message is new when its id is past the friend's last seen marker. */
export function isNewMessage(m: SocialMessage, friend: PetFriend): boolean {
  return m.id > friend.lastSeen
}

/** Advance lastSeen to the highest id in a batch. */
export function advanceLastSeen(friend: PetFriend, messages: SocialMessage[]): PetFriend {
  const max = messages.reduce((hi, m) => Math.max(hi, m.id), friend.lastSeen)
  return max === friend.lastSeen ? friend : { ...friend, lastSeen: max }
}

/** Extract a display line for the pet speech bubble. */
export function messageBubble(m: SocialMessage): string {
  try {
    const p = JSON.parse(m.payload) as { text?: string; emoji?: string }
    if (m.type === 'like') return `♥ ${p.emoji || 'like'}`
    const text = typeof p.text === 'string' ? p.text.slice(0, 80) : ''
    return text || '💬'
  } catch {
    return m.type === 'like' ? '♥' : '💬'
  }
}

/** Validate a friend handle has the name@url form. */
export function parseHandle(handle: string): { name: string; serverUrl: string } | null {
  const i = handle.indexOf('@')
  if (i <= 0 || i === handle.length - 1) return null
  const name = handle.slice(0, i)
  const serverUrl = handle.slice(i + 1)
  if (!/^https?:\/\//.test(serverUrl)) return null
  return { name, serverUrl }
}

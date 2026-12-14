import { createHash, createPublicKey, generateKeyPairSync, sign, verify, randomBytes } from 'node:crypto'
import { safeStorage } from 'electron'
import { getStore } from './store'

/**
 * Local pet social identity — an Ed25519 keypair that NEVER leaves the main
 * process. The private key is encrypted with Electron safeStorage and stored in
 * electron-store; when the OS keychain is unavailable we FAIL CLOSED (no keys,
 * social features disabled) rather than writing a plaintext private key.
 */

export interface PetIdentity {
  /** Short public id: first 16 hex chars of SHA-256(raw public key). */
  shortId: string
  /** Raw public key bytes, base64. Safe to hand out / attach to messages. */
  publicKey: string
  /** Human-facing address: name@normalizedServerUrl. */
  handle: string
}

export interface StoredIdentity {
  publicKey: string
  /** safeStorage-encrypted PKCS8 private key (base64). */
  privateKeyEncrypted: string
  handle: string
}

/** Normalize a server URL so the same server always yields the same handle. */
export function normalizeServerUrl(raw: string): string {
  try {
    const u = new URL(raw)
    const host = u.hostname.toLowerCase()
    // Drop default ports so https://x:443 and https://x are the same server.
    const defaultPort = (u.protocol === 'https:' && u.port === '443')
      || (u.protocol === 'http:' && u.port === '80')
    const authority = defaultPort ? host : `${host}${u.port ? `:${u.port}` : ''}`
    return `${u.protocol}//${authority}`
  } catch {
    return ''
  }
}

/** handle = <lowercased name>@<normalized server url>. */
export function makeHandle(name: string, serverUrl: string): string {
  const normalized = normalizeServerUrl(serverUrl)
  const cleanName = String(name || 'pet').trim().toLowerCase().replace(/[^\p{L}\p{N}_-]+/gu, '-')
  return `${cleanName || 'pet'}@${normalized || 'unknown'}`
}

/** Short stable id from the public key. */
export function shortIdOf(publicKeyBase64: string): string {
  return createHash('sha256').update(Buffer.from(publicKeyBase64, 'base64')).digest('hex').slice(0, 16)
}

/** Canonical signing bytes: the envelope minus `sig`, with stable key order. */
export function signingBytes(envelope: Record<string, unknown>): Buffer {
  const { sig, ...rest } = envelope
  // Explicit key order so signer and verifier agree regardless of insertion order.
  const ordered: Record<string, unknown> = {}
  for (const key of ['version', 'from', 'to', 'type', 'payload', 'ts', 'nonce']) {
    if (key in rest) ordered[key] = rest[key]
  }
  for (const key of Object.keys(rest).sort()) {
    if (!(key in ordered)) ordered[key] = rest[key]
  }
  return Buffer.from(JSON.stringify(ordered), 'utf8')
}

export function signEnvelope(envelope: Record<string, unknown>, privateKeyPem: string): string {
  return sign(null, signingBytes(envelope), privateKeyPem).toString('base64')
}

export function verifyEnvelope(envelope: Record<string, unknown>, publicKeyBase64: string): boolean {
  if (typeof envelope.sig !== 'string') return false
  try {
    const raw = Buffer.from(publicKeyBase64, 'base64')
    if (raw.length !== 32) return false // raw Ed25519 key, not SPKI DER
    const key = createPublicKey({
      key: { kty: 'OKP', crv: 'Ed25519', x: raw.toString('base64url') },
      format: 'jwk',
    })
    return verify(null, signingBytes(envelope), key, Buffer.from(envelope.sig, 'base64'))
  } catch {
    return false
  }
}

/** Generate a fresh keypair and encrypt the private key. Returns null when unsafe. */
export function createIdentity(name: string, serverUrl: string): StoredIdentity | null {
  if (!safeStorage.isEncryptionAvailable()) return null
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  // Ed25519 SPKI DER is a fixed 12-byte header + 32 raw bytes. The Go verifier
  // expects the RAW 32 bytes (ed25519.PublicKey), so strip the header — sending
  // DER would make every delivery fail server-side signature verification.
  const publicRaw = publicKey.export({ type: 'spki', format: 'der' }).subarray(12)
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  let encrypted: Buffer
  try {
    encrypted = safeStorage.encryptString(privatePem)
  } catch {
    return null
  }
  return {
    publicKey: publicRaw.toString('base64'),
    privateKeyEncrypted: encrypted.toString('base64'),
    handle: makeHandle(name, serverUrl),
  }
}

export function decryptPrivateKey(stored: StoredIdentity): string | null {
  if (!safeStorage.isEncryptionAvailable()) return null
  try {
    return safeStorage.decryptString(Buffer.from(stored.privateKeyEncrypted, 'base64'))
  } catch {
    return null
  }
}

export function randomNonce(): string {
  return randomBytes(16).toString('hex')
}

// ── store-backed accessors (main process only) ──────────────────────────────

export function getIdentity(): StoredIdentity | null {
  const raw = getStore().get('petIdentity')
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Partial<StoredIdentity>
  if (!r.publicKey || !r.privateKeyEncrypted || !r.handle) return null
  // Reject a plaintext private key that must never have been written.
  if (typeof r.privateKeyEncrypted === 'string' && r.privateKeyEncrypted.startsWith('plain:')) return null
  return r as StoredIdentity
}

export function ensureIdentity(name: string, serverUrl: string): StoredIdentity | null {
  return getIdentity() ?? createIdentityOrNull(name, serverUrl)
}

function createIdentityOrNull(name: string, serverUrl: string): StoredIdentity | null {
  const created = createIdentity(name, serverUrl)
  if (!created) return null
  getStore().set('petIdentity', created)
  return created
}

/** Public identity safe to expose over IPC (never includes the encrypted key). */
export function publicIdentity(): PetIdentity | null {
  const stored = getIdentity()
  if (!stored) return null
  return {
    shortId: shortIdOf(stored.publicKey),
    publicKey: stored.publicKey,
    handle: stored.handle,
  }
}

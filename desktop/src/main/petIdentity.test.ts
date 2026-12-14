import { describe, it, expect, vi, beforeEach } from 'vitest'
import { generateKeyPairSync } from 'node:crypto'

// Generate key material once: generateKeyPairSync uses libuv workers, and
// re-generating per test trips vitest's async-leak detector for no real leak.
const KEY_A = generateKeyPairSync('ed25519')
const KEY_B = generateKeyPairSync('ed25519')
const PUB_A = KEY_A.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
const PEM_A = KEY_A.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
const PUB_B = KEY_B.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')

const { cryptoState } = vi.hoisted(() => ({ cryptoState: { available: true } }))

vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: () => cryptoState.available,
    // Reversible stand-in that visibly marks ciphertext.
    encryptString: (s: string) => Buffer.from('enc:' + s, 'utf8'),
    decryptString: (b: Buffer) => {
      const text = b.toString('utf8')
      if (!text.startsWith('enc:')) throw new Error('not decryptable')
      return text.slice('enc:'.length)
    },
  },
}))

const storeData: Record<string, unknown> = {}
vi.mock('electron-store', () => ({
  default: class {
    get(k: string) { return storeData[k] }
    set(k: string, v: unknown) { storeData[k] = v }
  },
}))

import {
  createIdentity, decryptPrivateKey, ensureIdentity, getIdentity, makeHandle,
  normalizeServerUrl, publicIdentity, randomNonce, shortIdOf, signEnvelope,
  signingBytes, verifyEnvelope,
} from './petIdentity'
import { initStore } from './store'

const SERVER = 'https://Claw.Example.com:443/'

beforeEach(() => {
  cryptoState.available = true
  for (const k of Object.keys(storeData)) delete storeData[k]
  initStore()
})

describe('server URL + handle normalization', () => {
  it('canonicalizes case, trailing slash and default ports', () => {
    expect(normalizeServerUrl(SERVER)).toBe('https://claw.example.com')
    expect(normalizeServerUrl('http://x.local:80')).toBe('http://x.local')
    expect(normalizeServerUrl('https://x.local:8443')).toBe('https://x.local:8443')
    expect(normalizeServerUrl('not a url')).toBe('')
  })

  it('builds a stable lowercase handle', () => {
    expect(makeHandle('Lobster', SERVER)).toBe('lobster@https://claw.example.com')
    expect(makeHandle('', SERVER)).toBe('pet@https://claw.example.com')
  })
})

describe('envelope signing', () => {
  const envelope = {
    version: 1, from: 'a@x', to: 'b@y', type: 'like',
    payload: { text: 'hi' }, ts: 1_700_000_000_000, nonce: 'abc',
  }

  it('signs and verifies with the matching key pair', () => {
    const sig = signEnvelope(envelope, PEM_A)
    expect(verifyEnvelope({ ...envelope, sig }, PUB_A)).toBe(true)
  })

  it('rejects a tampered payload and a wrong key', () => {
    const sig = signEnvelope(envelope, PEM_A)
    expect(verifyEnvelope({ ...envelope, payload: { text: 'evil' }, sig }, PUB_A)).toBe(false)
    expect(verifyEnvelope({ ...envelope, sig }, PUB_B)).toBe(false)
  })

  it('signing bytes ignore key insertion order but exclude sig', () => {
    const a = { version: 1, from: 'a', sig: 'x', nonce: 'n' }
    const b = { nonce: 'n', sig: 'y', from: 'a', version: 1 }
    expect(signingBytes(a).equals(signingBytes(b))).toBe(true)
  })

  it('missing or malformed signatures fail closed', () => {
    expect(verifyEnvelope(envelope, 'not-base64!!')).toBe(false)
    expect(verifyEnvelope({ ...envelope, sig: 42 }, 'AAAA')).toBe(false)
  })

  it('nonces are random hex', () => {
    const a = randomNonce(), b = randomNonce()
    expect(a).toMatch(/^[0-9a-f]{32}$/)
    expect(a).not.toBe(b)
  })
})

describe('identity storage', () => {
  it('creates and round-trips an encrypted identity', () => {
    const created = createIdentity('Lobster', SERVER)!
    expect(created.handle).toBe('lobster@https://claw.example.com')
    expect(created.privateKeyEncrypted).not.toContain('PRIVATE KEY')
    expect(created.privateKeyEncrypted).not.toContain('plain:')
    const pem = decryptPrivateKey(created)!
    expect(pem).toContain('PRIVATE KEY')
    expect(shortIdOf(created.publicKey)).toMatch(/^[0-9a-f]{16}$/)
  })

  it('fails closed when the OS keychain is unavailable', () => {
    cryptoState.available = false
    expect(createIdentity('Lobster', SERVER)).toBeNull()
  })

  it('ensureIdentity persists once and reuses the stored identity', () => {
    const first = ensureIdentity('Lobster', SERVER)!
    const second = ensureIdentity('Lobster', SERVER)!
    expect(second).toEqual(first)
    expect(storeData.petIdentity).toEqual(first)
    const pub = publicIdentity()!
    expect(pub.handle).toBe(first.handle)
    expect(pub).not.toHaveProperty('privateKeyEncrypted')
  })

  it('rejects a plaintext private key that must never have been stored', () => {
    storeData.petIdentity = {
      publicKey: 'AAAA', privateKeyEncrypted: 'plain:c2VjcmV0', handle: 'a@b',
    }
    expect(getIdentity()).toBeNull()
    expect(publicIdentity()).toBeNull()
  })

  it('returns null for a garbage store value', () => {
    storeData.petIdentity = 'garbage'
    expect(getIdentity()).toBeNull()
  })
})

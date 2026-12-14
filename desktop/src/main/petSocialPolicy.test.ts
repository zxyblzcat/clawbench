import { describe, it, expect } from 'vitest'
import {
  advanceLastSeen, buildEnvelope, canonicalEnvelope, filterFriendMessages,
  isNewMessage, messageBubble, parseHandle,
} from './petSocialPolicy'
import type { PetFriend, SocialMessage } from './petSocialPolicy'

const friend = (handle: string, key: string, lastSeen = 0): PetFriend =>
  ({ handle, serverUrl: 'https://b.local', publicKey: key, nickname: 'B', lastSeen })

const msg = (id: number, from: string, key: string): SocialMessage =>
  ({ id, from, publicKey: key, type: 'note', payload: '{"text":"hi"}', nonce: `n${id}`, ts: 1 })

describe('envelope shaping', () => {
  it('builds a canonical envelope with a fixed key order', () => {
    const e = buildEnvelope('a@x', 'b@y', 'like', { emoji: '♥' }, 123, 'n1')
    expect(JSON.stringify(canonicalEnvelope(e))).toBe(
      '{"version":1,"from":"a@x","to":"b@y","type":"like","payload":{"emoji":"♥"},"ts":123,"nonce":"n1"}',
    )
  })
})

describe('friend whitelist', () => {
  it('keeps only known friends with the pinned key', () => {
    const good = friend('a@x', 'KEY_A')
    const messages = [
      msg(1, 'a@x', 'KEY_A'),      // known + pinned
      msg(2, 'a@x', 'KEY_OTHER'),  // known handle, wrong key (impersonation)
      msg(3, 'stranger@x', 'KEY_X'), // unknown handle
    ]
    expect(filterFriendMessages(messages, [good]).map((m) => m.id)).toEqual([1])
  })

  it('tracks lastSeen per friend', () => {
    const f = friend('a@x', 'KEY_A', 1)
    expect(isNewMessage(msg(1, 'a@x', 'KEY_A'), f)).toBe(false)
    expect(isNewMessage(msg(2, 'a@x', 'KEY_A'), f)).toBe(true)
    const advanced = advanceLastSeen(f, [msg(3, 'a@x', 'KEY_A'), msg(2, 'a@x', 'KEY_A')])
    expect(advanced.lastSeen).toBe(3)
    expect(advanceLastSeen(advanced, []).lastSeen).toBe(3)
  })
})

describe('display + handle helpers', () => {
  it('renders a bubble from like/note payloads and tolerates garbage', () => {
    expect(messageBubble({ ...msg(1, 'a', 'k'), type: 'like', payload: '{"emoji":"🦞"}' })).toBe('♥ 🦞')
    expect(messageBubble({ ...msg(1, 'a', 'k'), type: 'note', payload: '{"text":"你好"}' })).toBe('你好')
    expect(messageBubble({ ...msg(1, 'a', 'k'), type: 'note', payload: 'not-json' })).toBe('💬')
    expect(messageBubble({ ...msg(1, 'a', 'k'), type: 'like', payload: 'not-json' })).toBe('♥')
  })

  it('parses name@https-url handles and rejects malformed ones', () => {
    expect(parseHandle('lobster@https://a.local:20000')).toEqual({
      name: 'lobster', serverUrl: 'https://a.local:20000',
    })
    expect(parseHandle('no-at-sign')).toBeNull()
    expect(parseHandle('name@not-a-url')).toBeNull()
    expect(parseHandle('@https://a.local')).toBeNull()
  })
})

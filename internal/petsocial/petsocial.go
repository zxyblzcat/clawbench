// Package petsocial holds the pure rules for the cross-user pet social mailbox:
// message envelope, Ed25519 verification, replay window and per-handle rate
// limiting. It has no dependency on handler/db/service so every security rule
// can be unit-tested in isolation. The desktop shell holds the private key; the
// server only ever verifies signatures.
package petsocial

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"time"
)

// Envelope is the signed unit delivered to a recipient's public mailbox.
// Sig covers every field except itself, serialized canonically (see Bytes).
type Envelope struct {
	Version int             `json:"version"`
	From    string          `json:"from"`
	To      string          `json:"to"`
	Type    string          `json:"type"`
	Payload json.RawMessage `json:"payload"`
	TS      int64           `json:"ts"`
	Nonce   string          `json:"nonce"`
	Sig     string          `json:"sig"`
	// PublicKey is the sender's RAW 32-byte Ed25519 public key (base64), NOT
	// SPKI DER — Go's ed25519.Verify consumes the raw form directly.
	// It is NOT signed separately: the signature is verified against it, and
	// the handle↔key binding is pinned on first delivery by the store layer.
	PublicKey string `json:"publicKey"`
}

// Bytes returns the canonical signing bytes: a fixed key order, excluding sig
// and publicKey. Both signer (desktop shell) and verifier (server) must use the
// same order, which is why this lives in one place.
func Bytes(e Envelope) ([]byte, error) {
	canonical := struct {
		Version int             `json:"version"`
		From    string          `json:"from"`
		To      string          `json:"to"`
		Type    string          `json:"type"`
		Payload json.RawMessage `json:"payload"`
		TS      int64           `json:"ts"`
		Nonce   string          `json:"nonce"`
	}{e.Version, e.From, e.To, e.Type, e.Payload, e.TS, e.Nonce}
	return json.Marshal(canonical)
}

const (
	// Version is the current envelope format. Unknown versions are rejected.
	Version = 1
	// MaxSkew is the allowed clock skew between sender and receiver.
	MaxSkew = 5 * time.Minute
)

var (
	ErrVersion   = errors.New("petsocial: unsupported envelope version")
	ErrBadSig    = errors.New("petsocial: invalid signature")
	ErrBadKey    = errors.New("petsocial: invalid public key")
	ErrSkew      = errors.New("petsocial: timestamp outside window")
	ErrMalformed = errors.New("petsocial: malformed envelope")
	ErrRateLimit = errors.New("petsocial: rate limited")
)

// Verify checks version, clock skew and the Ed25519 signature. It does NOT pin
// the handle↔key binding or dedupe nonces — those need store state and happen
// in the handler. `now` is injectable for deterministic tests.
func Verify(e Envelope, now time.Time) error {
	if e.Version != Version || e.From == "" || e.To == "" || e.Type == "" || e.Nonce == "" {
		return ErrVersion
	}
	if delta := now.Sub(time.UnixMilli(e.TS)); delta > MaxSkew || delta < -MaxSkew {
		return ErrSkew
	}
	pub, err := base64.StdEncoding.DecodeString(e.PublicKey)
	if err != nil || len(pub) != ed25519.PublicKeySize {
		return ErrBadKey
	}
	sig, err := base64.StdEncoding.DecodeString(e.Sig)
	if err != nil || len(sig) != ed25519.SignatureSize {
		return ErrBadSig
	}
	body, err := Bytes(e)
	if err != nil {
		return ErrMalformed
	}
	if !ed25519.Verify(ed25519.PublicKey(pub), body, sig) {
		return ErrBadSig
	}
	return nil
}

// AllowedTypes is the small fixed vocabulary the mailbox accepts. Keeping it
// closed prevents arbitrary payloads being relayed to a pet window.
var AllowedTypes = map[string]bool{
	"like": true,
	"note": true,
}

func IsAllowedType(t string) bool { return AllowedTypes[t] }

// Limiter is a per-handle token bucket. A public write endpoint must rate limit
// abuse; this is a best-effort cost raise, NOT a defence against Sybil attacks.
type Limiter struct {
	mu      sync.Mutex
	buckets map[string]*bucket
	rate    float64 // tokens per second
	burst   int
	now     func() time.Time
}

type bucket struct {
	tokens float64
	last   time.Time
}

func NewLimiter(perSecond float64, burst int) *Limiter {
	if perSecond <= 0 {
		perSecond = 1
	}
	if burst <= 0 {
		burst = 1
	}
	return &Limiter{
		buckets: make(map[string]*bucket),
		rate:    perSecond,
		burst:   burst,
		now:     time.Now,
	}
}

// Allow consumes one token for handle, or returns the retry delay.
func (l *Limiter) Allow(handle string) (time.Duration, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.now()
	b, ok := l.buckets[handle]
	if !ok {
		b = &bucket{tokens: float64(l.burst), last: now}
		l.buckets[handle] = b
	}
	elapsed := now.Sub(b.last).Seconds()
	if elapsed > 0 {
		b.tokens += elapsed * l.rate
		if b.tokens > float64(l.burst) {
			b.tokens = float64(l.burst)
		}
		b.last = now
	}
	if b.tokens >= 1 {
		b.tokens--
		return 0, nil
	}
	retry := time.Duration((1 - b.tokens) / l.rate * float64(time.Second))
	if retry < time.Second {
		retry = time.Second
	}
	return retry, fmt.Errorf("%w: retry in %s", ErrRateLimit, retry)
}

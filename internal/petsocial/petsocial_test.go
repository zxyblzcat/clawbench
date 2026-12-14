package petsocial

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"testing"
	"time"
)

func signedEnvelope(t *testing.T, ts int64) (Envelope, ed25519.PrivateKey) {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	e := Envelope{
		Version:   Version,
		From:      "lobster@https://a.local",
		To:        "crab@https://b.local",
		Type:      "like",
		Payload:   json.RawMessage(`{"emoji":"♥"}`),
		TS:        ts,
		Nonce:     "abc123",
		PublicKey: base64.StdEncoding.EncodeToString(pub),
	}
	body, err := Bytes(e)
	if err != nil {
		t.Fatal(err)
	}
	e.Sig = base64.StdEncoding.EncodeToString(ed25519.Sign(priv, body))
	return e, priv
}

func TestVerifyAcceptsValidEnvelope(t *testing.T) {
	e, _ := signedEnvelope(t, time.Now().UnixMilli())
	if err := Verify(e, time.Now()); err != nil {
		t.Fatalf("valid envelope rejected: %v", err)
	}
}

// TestVerifyAcceptsSignatureFromShell pins the reverse direction of the
// cross-language contract: a signature produced by the Electron shell (raw
// 32-byte public key, canonical JSON) must verify on the Go server.
func TestVerifyAcceptsSignatureFromShell(t *testing.T) {
	e := Envelope{
		Version:   1,
		From:      "js@x",
		To:        "go@y",
		Type:      "note",
		Payload:   json.RawMessage(`{"text":"hello"}`),
		TS:        1700000000000,
		Nonce:     "js1",
		Sig:       "b/YYYUBBTG1jbnHh+Th+qhP5zaa/l/KoCLl5xFj/b2MhpNsr9MsxbuYrTHaJqYmtIerAZIAqNH8cPkev/DJuBQ==",
		PublicKey: "Szi0MGq3ukjNV+WVWQ/jddbTtUc6P/5MMJynpcUFNXI=",
	}
	if err := Verify(e, time.UnixMilli(1700000000000)); err != nil {
		t.Fatalf("shell signature rejected: %v", err)
	}
	tampered := e
	tampered.Nonce = "js2"
	if err := Verify(tampered, time.UnixMilli(1700000000000)); err == nil {
		t.Fatal("tampered shell signature accepted")
	}
}

func TestVerifyRejectsTampering(t *testing.T) {
	e, _ := signedEnvelope(t, time.Now().UnixMilli())
	e.Payload = json.RawMessage(`{"emoji":"evil"}`)
	if err := Verify(e, time.Now()); err == nil {
		t.Fatal("tampered payload accepted")
	}
}

func TestVerifyRejectsClockSkew(t *testing.T) {
	now := time.Now()
	e, _ := signedEnvelope(t, now.Add(-10*time.Minute).UnixMilli())
	if err := Verify(e, now); err == nil {
		t.Fatal("stale envelope accepted")
	}
	e2, _ := signedEnvelope(t, now.Add(10*time.Minute).UnixMilli())
	if err := Verify(e2, now); err == nil {
		t.Fatal("future envelope accepted")
	}
}

func TestVerifyRejectsMalformedKeys(t *testing.T) {
	e, _ := signedEnvelope(t, time.Now().UnixMilli())
	e.PublicKey = "!!!not-base64"
	if err := Verify(e, time.Now()); err == nil {
		t.Fatal("bad public key accepted")
	}
	e2, _ := signedEnvelope(t, time.Now().UnixMilli())
	e2.Sig = "short"
	if err := Verify(e2, time.Now()); err == nil {
		t.Fatal("bad signature accepted")
	}
}

func TestVerifyRejectsUnknownVersionAndType(t *testing.T) {
	e, _ := signedEnvelope(t, time.Now().UnixMilli())
	e.Version = 99
	if err := Verify(e, time.Now()); err == nil {
		t.Fatal("unknown version accepted")
	}
	if IsAllowedType("arbitrary") {
		t.Fatal("unknown type allowed")
	}
	if !IsAllowedType("like") || !IsAllowedType("note") {
		t.Fatal("known types rejected")
	}
}

func TestLimiterPerHandle(t *testing.T) {
	now := time.Now()
	l := NewLimiter(1, 2)
	l.now = func() time.Time { return now }
	if _, err := l.Allow("a"); err != nil {
		t.Fatal(err)
	}
	if _, err := l.Allow("a"); err != nil {
		t.Fatal(err)
	}
	if _, err := l.Allow("a"); err == nil {
		t.Fatal("third burst request should be limited")
	}
	// A different handle has its own bucket.
	if _, err := l.Allow("b"); err != nil {
		t.Fatalf("other handle limited: %v", err)
	}
	// After a second, one token refills.
	now = now.Add(time.Second)
	if _, err := l.Allow("a"); err != nil {
		t.Fatalf("refilled token rejected: %v", err)
	}
}

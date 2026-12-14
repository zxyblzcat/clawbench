package handler

import (
	"crypto/ed25519"
	"crypto/rand"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"clawbench/internal/dbschema"
	"clawbench/internal/petsocial"
	"clawbench/internal/store"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	_ "modernc.org/sqlite"
)

// petMailFixture installs an isolated in-memory DB with just the pet_mail table
// and restores the global store handle afterwards.
func petMailFixture(t *testing.T) *sql.DB {
	t.Helper()
	db, err := sql.Open("sqlite", ":memory:")
	require.NoError(t, err)
	db.SetMaxOpenConns(1)
	_, err = db.Exec(dbschema.PetMailDDL)
	require.NoError(t, err)
	restore := store.SetDBForTest(db, db)
	t.Cleanup(func() {
		restore()
		_ = db.Close()
	})
	return db
}

func petEnvelope(t *testing.T, from, to, typ, nonce string) (petsocial.Envelope, ed25519.PrivateKey) {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	require.NoError(t, err)
	e := petsocial.Envelope{
		Version:   petsocial.Version,
		From:      from,
		To:        to,
		Type:      typ,
		Payload:   json.RawMessage(`{"text":"hi"}`),
		TS:        time.Now().UnixMilli(),
		Nonce:     nonce,
		PublicKey: base64.StdEncoding.EncodeToString(pub),
	}
	body, err := petsocial.Bytes(e)
	require.NoError(t, err)
	e.Sig = base64.StdEncoding.EncodeToString(ed25519.Sign(priv, body))
	return e, priv
}

func postPetMail(t *testing.T, e petsocial.Envelope) *httptest.ResponseRecorder {
	t.Helper()
	body, _ := json.Marshal(e)
	req := httptest.NewRequest(http.MethodPost, "/api/pet/mail", strings.NewReader(string(body)))
	rec := httptest.NewRecorder()
	ServePetMailDeliver(rec, req)
	return rec
}

func TestPetMailDeliverAndList(t *testing.T) {
	petMailFixture(t)
	e, _ := petEnvelope(t, "lobster@https://a.local", "crab@https://b.local", "like", "n1")

	rec := postPetMail(t, e)
	assert.Equal(t, http.StatusOK, rec.Code, rec.Body.String())

	// The inbox handler itself just queries; auth is applied by the route
	// wrapper (register). The drift test pins GET /api/pet/inbox as authenticated.
	list := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/pet/inbox?handle=crab@https://b.local", nil)
	ServePetMailInbox(list, req)
	assert.Equal(t, http.StatusOK, list.Code, list.Body.String())
	var out struct {
		Messages []struct {
			From string `json:"from"`
			Type string `json:"type"`
		} `json:"messages"`
	}
	require.NoError(t, json.Unmarshal(list.Body.Bytes(), &out))
	require.Len(t, out.Messages, 1)
	assert.Equal(t, "lobster@https://a.local", out.Messages[0].From)
	assert.Equal(t, "like", out.Messages[0].Type)
}

func TestPetMailRejectsBadSignatureAndReplay(t *testing.T) {
	petMailFixture(t)
	e, _ := petEnvelope(t, "a@x", "b@y", "note", "n1")

	// Tampered payload -> 400.
	bad := e
	bad.Payload = json.RawMessage(`{"text":"evil"}`)
	assert.Equal(t, http.StatusBadRequest, postPetMail(t, bad).Code)

	// Valid delivery, then the same (from, nonce) replay -> 409.
	assert.Equal(t, http.StatusOK, postPetMail(t, e).Code)
	replay := postPetMail(t, e)
	assert.Equal(t, http.StatusConflict, replay.Code)
}

func TestPetMailPinsSenderKey(t *testing.T) {
	petMailFixture(t)
	e1, _ := petEnvelope(t, "a@x", "b@y", "like", "n1")
	assert.Equal(t, http.StatusOK, postPetMail(t, e1).Code)

	// Same handle, different generated key -> forbidden (impersonation attempt).
	e2, _ := petEnvelope(t, "a@x", "b@y", "like", "n2")
	assert.Equal(t, http.StatusForbidden, postPetMail(t, e2).Code)
}

func TestPetMailRejectsUnknownType(t *testing.T) {
	petMailFixture(t)
	e, _ := petEnvelope(t, "a@x", "b@y", "arbitrary", "n1")
	assert.Equal(t, http.StatusBadRequest, postPetMail(t, e).Code)
}

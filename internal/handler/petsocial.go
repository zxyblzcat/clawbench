package handler

import (
	"database/sql"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"time"

	"clawbench/internal/middleware"
	"clawbench/internal/petsocial"
	"clawbench/internal/store"
)

// Pet social mailbox. Only the DELIVERY endpoint is public: a sender has no
// session cookie on the recipient's server. Reading one's own mailbox stays
// authenticated (session cookie) — no reason to expose received messages.

const petMailMaxBody = 16 << 10 // 16 KiB is plenty for a like/note envelope

// petLimiter rate-limits anonymous deliveries per sender handle. This raises
// the cost of spam; it is not a Sybil defence. 5/min with burst 10.
var petLimiter = petsocial.NewLimiter(5.0/60.0, 10)

// ServePetMail dispatches by method: GET reads own mailbox (cookie required),
// POST accepts an anonymous signed delivery (public). registerRaw mounts this
// once so the mux sees a single path and openapi drift stays satisfied.
func ServePetMail(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		if !middleware.IsAuthenticated(r) {
			writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "authentication required"})
			return
		}
		servePetMailList(w, r)
	case http.MethodPost:
		servePetMailDeliver(w, r)
	default:
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
	}
}

// servePetMailDeliver accepts a signed envelope from any sender and stores it
// in the recipient's mailbox. Public by necessity; every security check is on
// the message itself, never on the caller's identity.
func servePetMailDeliver(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, petMailMaxBody)
	raw, err := io.ReadAll(r.Body)
	if err != nil {
		writeJSON(w, http.StatusRequestEntityTooLarge, map[string]string{"error": "body too large"})
		return
	}
	var env petsocial.Envelope
	if err := json.Unmarshal(raw, &env); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid envelope"})
		return
	}
	if !petsocial.IsAllowedType(env.Type) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "unsupported message type"})
		return
	}
	if err := petsocial.Verify(env, time.Now()); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	if retry, err := petLimiter.Allow(env.From); err != nil {
		w.Header().Set("Retry-After", strconv.Itoa(int(retry.Seconds())))
		writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": err.Error()})
		return
	}
	// Pin handle -> public key on first delivery; a later different key for the
	// same handle is rejected, so a stranger cannot impersonate an existing pet.
	if !pinPetSender(env.From, env.PublicKey) {
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "sender key mismatch"})
		return
	}
	payload, _ := json.Marshal(env.Payload)
	_, err = store.WriteDB().Exec(`INSERT INTO pet_mail (recipient, sender, sender_key, msg_type, payload, nonce, sent_at)
		VALUES (?, ?, ?, ?, ?, ?, ?)`,
		env.To, env.From, env.PublicKey, env.Type, string(payload), env.Nonce, env.TS)
	if err != nil {
		// Unique(sender, nonce) violation = replay; report as a normal rejection.
		if strings.Contains(strings.ToLower(err.Error()), "unique") {
			writeJSON(w, http.StatusConflict, map[string]string{"error": "duplicate message"})
			return
		}
		slog.Warn("pet mail insert failed", "error", err)
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "store failed"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// servePetMailList returns the caller's mailbox. `since` is an optional message id.
func servePetMailList(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
		return
	}
	recipient := r.URL.Query().Get("handle")
	if recipient == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "missing handle"})
		return
	}
	since := 0
	if v := r.URL.Query().Get("since"); v != "" {
		parsed, err := strconv.Atoi(v)
		if err != nil || parsed < 0 {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid since"})
			return
		}
		since = parsed
	}
	rows, err := store.ReadDB().Query(`SELECT id, sender, sender_key, msg_type, payload, nonce, sent_at
		FROM pet_mail WHERE recipient = ? AND id > ? ORDER BY id LIMIT 100`, recipient, since)
	if err != nil {
		slog.Warn("pet mail list failed", "error", err)
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "read failed"})
		return
	}
	defer func() { _ = rows.Close() }()
	type mail struct {
		ID        int64           `json:"id"`
		From      string          `json:"from"`
		PublicKey string          `json:"publicKey"`
		Type      string          `json:"type"`
		Payload   json.RawMessage `json:"payload"`
		Nonce     string          `json:"nonce"`
		TS        int64           `json:"ts"`
	}
	out := []mail{}
	for rows.Next() {
		var m mail
		var payload string
		if err := rows.Scan(&m.ID, &m.From, &m.PublicKey, &m.Type, &payload, &m.Nonce, &m.TS); err != nil {
			slog.Warn("pet mail scan failed", "error", err)
			continue
		}
		m.Payload = json.RawMessage(payload)
		out = append(out, m)
	}
	writeJSON(w, http.StatusOK, map[string]any{"messages": out})
}

// pinPetSender returns false when the handle is already bound to a different
// key. The first delivery establishes the binding.
func pinPetSender(handle, publicKey string) bool {
	var stored string
	err := store.ReadDB().QueryRow(
		`SELECT sender_key FROM pet_mail WHERE sender = ? ORDER BY id LIMIT 1`, handle,
	).Scan(&stored)
	if err == sql.ErrNoRows {
		return true
	}
	if err != nil {
		slog.Warn("pet sender lookup failed", "error", err)
		return false
	}
	return stored == publicKey
}


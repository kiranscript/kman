package admin

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/kiranscript/kman/internal/store"
)

// maxRotations is how many rotations KeyRotations lists.
const maxRotations = 50

// KeyRotations is how often a key's secret was replaced, and what became of the
// secrets it replaced.
type KeyRotations struct {
	KeyID     string        `json:"key_id"`
	Rotations []KeyRotation `json:"rotations" doc:"The newest first, at most 50, from the audit log: a rotation pruned from it is not listed."`
	Total     int           `json:"total" doc:"How many rotations the audit log holds. More than the length of rotations when the list was cut."`
}

// KeyRotation is one rotation of a key, a credential compromise's included.
type KeyRotation struct {
	At           time.Time `json:"at"`
	Actor        string    `json:"actor" doc:"The admin token that rotated the key."`
	GraceSeconds int64     `json:"grace_seconds" doc:"The grace period asked for."`
	IncidentID   int64     `json:"incident_id,omitempty" doc:"The incident it was done for."`
	// OldSecretUntil is cut short by a later rotation or a revocation.
	OldSecretUntil     time.Time `json:"old_secret_until" doc:"When the secret it replaced stopped working, or will: at the end of the grace period, or sooner if the key was rotated again or revoked."`
	OldSecretKeptUntil time.Time `json:"old_secret_kept_until" doc:"Until when kman keeps that secret's hash, to recognise it. It never works again."`
}

// KeyRotations returns a key's rotations, the newest first. It reads and
// changes nothing.
func (s *Service) KeyRotations(ctx context.Context, req KeyRef) (KeyRotations, error) {
	out := KeyRotations{KeyID: req.ID, Rotations: []KeyRotation{}}
	err := s.read(ctx, func(tx *store.Tx) error {
		k, err := tx.Key(req.ID)
		if err != nil {
			return fromStore(err, "key "+req.ID)
		}
		entries, err := tx.AuditEntriesOf("key", k.ID, "key.rotate")
		if err != nil {
			return err
		}
		out.Total = len(entries)
		var next time.Time // when the rotation after this one was made
		for _, e := range entries[:min(len(entries), maxRotations)] {
			var made rotationAudit
			if err := json.Unmarshal([]byte(e.AfterJSON), &made); err != nil {
				return fmt.Errorf("admin: audit entry %d: %w", e.ID, err)
			}
			until := e.TS.Add(seconds(made.GraceSeconds))
			if !next.IsZero() && next.Before(until) {
				until = next
			}
			// A second rotation retires the older secret then, and its hash is kept
			// from then. A revocation stops it working without retiring it early.
			r := KeyRotation{At: e.TS, Actor: e.Actor, GraceSeconds: made.GraceSeconds, IncidentID: e.IncidentID,
				OldSecretUntil: until, OldSecretKeptUntil: until.Add(retiredFor)}
			if !k.RevokedAt.IsZero() && k.RevokedAt.Before(r.OldSecretUntil) {
				r.OldSecretUntil = k.RevokedAt
			}
			out.Rotations = append(out.Rotations, r)
			next = e.TS
		}
		return nil
	})
	return out, err
}

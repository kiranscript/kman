package admin

import (
	"context"
	"encoding/json"
	"time"

	"github.com/kiranscript/kman/internal/store"
)

// AuditEntry is one change in the audit log.
type AuditEntry struct {
	ID         int64           `json:"id" doc:"Rising with each entry; the cursor for paging."`
	Time       time.Time       `json:"time"`
	Actor      string          `json:"actor" doc:"Who made the change: an admin token's name, or system:<what> for kman itself."`
	Action     string          `json:"action" doc:"Such as admin_token.create or settings.set."`
	TargetKind string          `json:"target_kind"`
	TargetID   string          `json:"target_id"`
	IncidentID int64           `json:"incident_id,omitempty"`
	Before     json.RawMessage `json:"before,omitempty" doc:"The target before the change, where the action records it. Never a secret."`
	After      json.RawMessage `json:"after,omitempty" doc:"The target after the change, where the action records it. Never a secret."`
	ClientIP   string          `json:"client_ip,omitempty"`
}

// AuditQuery picks a page of the audit log. Entries always come oldest
// first.
type AuditQuery struct {
	After  int64  `json:"-" query:"after" doc:"Return the entries after this id, from the start of the log when 0."`
	Limit  int    `json:"-" query:"limit" doc:"The most entries to return, 1 to 1000. Default 100."`
	Latest bool   `json:"-" query:"latest" doc:"Return the newest entries instead. after must then be 0."`
	Before int64  `json:"-" query:"before" doc:"Return the newest entries older than the one with this id: the first of the page before. after must then be 0."`
	Actor  string `json:"-" query:"actor" doc:"Only entries by this actor, matched whole: an admin token's name, or system:<what>."`
	Action string `json:"-" query:"action" doc:"Only entries of this action, matched whole, such as key.rotate."`
}

// AuditPage is a page of the audit log.
type AuditPage struct {
	Entries []AuditEntry `json:"entries"`
	More    bool         `json:"more" doc:"Whether the log holds more entries that match beyond this page: after it, or before it with latest or before."`
}

// AuditNames is who and what the audit log holds, for narrowing it.
type AuditNames struct {
	Actors  []string `json:"actors" doc:"Every actor with an entry, in order."`
	Actions []string `json:"actions" doc:"Every action with an entry, in order."`
}

const (
	defaultAuditLimit = 100
	maxAuditLimit     = 1000
)

// Audit returns a page of the audit log.
func (s *Service) Audit(ctx context.Context, q AuditQuery) (AuditPage, error) {
	switch {
	case q.Limit < 0 || q.Limit > maxAuditLimit:
		return AuditPage{}, errorf(CodeInvalid, "limit must be from 1 to %d", maxAuditLimit)
	case q.After < 0:
		return AuditPage{}, errorf(CodeInvalid, "after must not be negative")
	case q.Before < 0:
		return AuditPage{}, errorf(CodeInvalid, "before must not be negative")
	case q.Latest && q.After != 0:
		return AuditPage{}, errorf(CodeInvalid, "latest pages back from the newest entry, so it takes no after")
	case q.Before != 0 && q.After != 0:
		return AuditPage{}, errorf(CodeInvalid, "before pages back from an entry, so it takes no after")
	}
	if q.Limit == 0 {
		q.Limit = defaultAuditLimit
	}
	// Paging back takes the newest of what matches; paging on takes the oldest.
	back := q.Latest || q.Before != 0
	out := AuditPage{Entries: []AuditEntry{}}
	err := s.read(ctx, func(tx *store.Tx) error {
		es, err := tx.ListAuditEntries(store.AuditFilter{AfterID: q.After, BeforeID: q.Before, Actor: q.Actor, Action: q.Action, Newest: back}, q.Limit+1)
		if len(es) > q.Limit {
			out.More = true
			if back {
				es = es[1:]
			} else {
				es = es[:q.Limit]
			}
		}
		for _, e := range es {
			out.Entries = append(out.Entries, AuditEntry{
				ID: e.ID, Time: e.TS, Actor: e.Actor, Action: e.Action, TargetKind: e.TargetKind, TargetID: e.TargetID,
				IncidentID: e.IncidentID, Before: rawOrNil(e.BeforeJSON), After: rawOrNil(e.AfterJSON), ClientIP: e.ClientIP,
			})
		}
		return err
	})
	return out, err
}

// AuditNames returns every actor and every action the audit log holds. It
// reads and changes nothing.
func (s *Service) AuditNames(ctx context.Context) (AuditNames, error) {
	out := AuditNames{Actors: []string{}, Actions: []string{}}
	err := s.read(ctx, func(tx *store.Tx) error {
		actors, actions, err := tx.AuditNames()
		out.Actors, out.Actions = append(out.Actors, actors...), append(out.Actions, actions...)
		return err
	})
	return out, err
}

func rawOrNil(s string) json.RawMessage {
	if s == "" {
		return nil
	}
	return json.RawMessage(s)
}

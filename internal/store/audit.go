package store

import (
	"database/sql"
	"strings"
	"time"
)

// AuditEntry is one change recorded in the audit log. Entries are only ever
// appended: a trigger refuses every UPDATE, and every DELETE except the
// guarded prune. Before and After never hold secrets.
type AuditEntry struct {
	ID         int64 // assigned by AppendAudit
	TS         time.Time
	Actor      string // such as "owner" or "system:detect"
	Action     string
	TargetKind string
	TargetID   string
	IncidentID int64  // 0 for none
	BeforeJSON string // "" for none
	AfterJSON  string // "" for none
	ClientIP   string // "" for none
	RequestID  string // "" for none
}

const auditColumns = `id, ts, actor, action, target_kind, target_id, incident_id,
	before_json, after_json, client_ip, request_id`

// AppendAudit appends e and returns its id.
func (tx *Tx) AppendAudit(e AuditEntry) (int64, error) {
	res, err := tx.tx.ExecContext(tx.ctx, `INSERT INTO audit_log (ts, actor, action, target_kind, target_id,
		incident_id, before_json, after_json, client_ip, request_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		toMilli(e.TS), e.Actor, e.Action, e.TargetKind, e.TargetID,
		nullInt(e.IncidentID), nullString(e.BeforeJSON), nullString(e.AfterJSON), nullString(e.ClientIP), nullString(e.RequestID))
	if err != nil {
		return 0, typed(err, "append audit entry")
	}
	id, err := res.LastInsertId()
	if err != nil {
		return 0, typed(err, "append audit entry")
	}
	return id, nil
}

// An AuditFilter picks audit entries. A field left empty narrows nothing.
type AuditFilter struct {
	AfterID, BeforeID int64 // entries with ids above, and below, these
	Actor, Action     string
	// Newest takes the newest entries that match, not the oldest.
	Newest bool
}

// ListAuditEntries returns up to limit entries that match f, oldest first.
func (tx *Tx) ListAuditEntries(f AuditFilter, limit int) ([]AuditEntry, error) {
	where, args := []string{"id > ?"}, []any{f.AfterID}
	if f.BeforeID > 0 {
		where, args = append(where, "id < ?"), append(args, f.BeforeID)
	}
	if f.Actor != "" {
		where, args = append(where, "actor = ?"), append(args, f.Actor)
	}
	if f.Action != "" {
		where, args = append(where, "action = ?"), append(args, f.Action)
	}
	query := `SELECT ` + auditColumns + ` FROM audit_log WHERE ` + strings.Join(where, " AND ") + ` ORDER BY id`
	if f.Newest {
		query = `SELECT * FROM (` + query + ` DESC LIMIT ?) ORDER BY id`
	} else {
		query += ` LIMIT ?`
	}
	return tx.auditEntries(query, append(args, limit)...)
}

// AuditEntries returns up to limit entries with ids above afterID, oldest
// first. Pass afterID 0 to start from the beginning.
func (tx *Tx) AuditEntries(afterID int64, limit int) ([]AuditEntry, error) {
	return tx.ListAuditEntries(AuditFilter{AfterID: afterID}, limit)
}

// LatestAuditEntries returns the newest limit entries, oldest first.
func (tx *Tx) LatestAuditEntries(limit int) ([]AuditEntry, error) {
	return tx.ListAuditEntries(AuditFilter{Newest: true}, limit)
}

// AuditNames returns every actor and every action the log holds, each in order.
func (tx *Tx) AuditNames() (actors, actions []string, err error) {
	if actors, err = tx.distinct(`SELECT DISTINCT actor FROM audit_log ORDER BY actor`); err != nil {
		return nil, nil, err
	}
	actions, err = tx.distinct(`SELECT DISTINCT action FROM audit_log ORDER BY action`)
	return actors, actions, err
}

func (tx *Tx) distinct(query string) ([]string, error) {
	rows, err := tx.tx.QueryContext(tx.ctx, query)
	if err != nil {
		return nil, typed(err, "list audit names")
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var s string
		if err := rows.Scan(&s); err != nil {
			return nil, typed(err, "list audit names")
		}
		out = append(out, s)
	}
	if err := rows.Err(); err != nil {
		return nil, typed(err, "list audit names")
	}
	return out, nil
}

// AuditEntriesOf returns every entry of action about one target, the newest
// first.
func (tx *Tx) AuditEntriesOf(targetKind, targetID, action string) ([]AuditEntry, error) {
	return tx.auditEntries(`SELECT `+auditColumns+` FROM audit_log WHERE target_kind = ? AND target_id = ? AND action = ? ORDER BY ts DESC, id DESC`,
		targetKind, targetID, action)
}

func (tx *Tx) auditEntries(query string, args ...any) ([]AuditEntry, error) {
	rows, err := tx.tx.QueryContext(tx.ctx, query, args...)
	if err != nil {
		return nil, typed(err, "list audit entries")
	}
	defer rows.Close()
	var out []AuditEntry
	for rows.Next() {
		var e AuditEntry
		var ts int64
		var incident sql.NullInt64
		var before, after, ip, req sql.NullString
		if err := rows.Scan(&e.ID, &ts, &e.Actor, &e.Action, &e.TargetKind, &e.TargetID,
			&incident, &before, &after, &ip, &req); err != nil {
			return nil, typed(err, "list audit entries")
		}
		e.TS = fromMilli(ts)
		e.IncidentID, e.BeforeJSON, e.AfterJSON, e.ClientIP, e.RequestID =
			incident.Int64, before.String, after.String, ip.String, req.String
		out = append(out, e)
	}
	if err := rows.Err(); err != nil {
		return nil, typed(err, "list audit entries")
	}
	return out, nil
}

// nullString stores "" as NULL.
func nullString(s string) sql.NullString { return sql.NullString{String: s, Valid: s != ""} }

// nullInt stores 0 as NULL.
func nullInt(n int64) sql.NullInt64 { return sql.NullInt64{Int64: n, Valid: n != 0} }

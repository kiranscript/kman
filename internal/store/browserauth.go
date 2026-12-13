package store

import (
	"database/sql"
	"time"
)

// Setup token purposes stored in setup_tokens.purpose.
const (
	SetupPurposeSetup = "setup"
	SetupPurposeReset = "reset"
)

// OperatorAuth is the single-operator Argon2id password record (row id = 1).
type OperatorAuth struct {
	PasswordHash string
	ArgonTime    int
	ArgonMemory  int
	ArgonThreads int
	CreatedAt    time.Time
	UpdatedAt    time.Time
}

// DashboardSession is a persistent browser session stored in SQLite.
// Only the SHA-256 hash of its secret cookie is stored.
type DashboardSession struct {
	ID            string // "ds_" plus 12 base62, assigned by CreateDashboardSession
	TokenHash     []byte // 32-byte SHA-256 hash of cookie secret
	CreatedAt     time.Time
	LastUsedAt    time.Time
	IdleUntil     time.Time
	ExpiresAt     time.Time
	Remembered    bool
	ElevatedUntil time.Time // zero when not elevated
	Client        string
	ClientIP      string
	RevokedAt     time.Time // zero while live
}

// SetupToken is a single-use browser onboarding or password-reset token.
// Only the SHA-256 hash of its raw token is stored.
type SetupToken struct {
	ID         string // "st_" plus 12 base62, assigned by CreateSetupToken
	TokenHash  []byte // 32-byte SHA-256 hash of raw token
	Purpose    string // SetupPurposeSetup or SetupPurposeReset
	CreatedAt  time.Time
	ExpiresAt  time.Time
	ConsumedAt time.Time // zero until consumed
}

const (
	operatorAuthColumns     = `password_hash, argon_time, argon_memory, argon_threads, created_at, updated_at`
	dashboardSessionColumns = `id, token_hash, created_at, last_used_at, idle_until, expires_at, remembered, elevated_until, client, client_ip, revoked_at`
	setupTokenColumns       = `id, token_hash, purpose, created_at, expires_at, consumed_at`
)

// HasOperatorPassword reports whether an operator password record exists.
func (tx *Tx) HasOperatorPassword() (bool, error) {
	var n int
	if err := tx.tx.QueryRowContext(tx.ctx, `SELECT count(*) FROM operator_auth WHERE id = 1`).Scan(&n); err != nil {
		return false, typed(err, "check operator password")
	}
	return n > 0, nil
}

// OperatorAuth returns the operator authentication record, or ErrNotFound if setup is pending.
func (tx *Tx) OperatorAuth() (OperatorAuth, error) {
	row := tx.tx.QueryRowContext(tx.ctx, `SELECT `+operatorAuthColumns+` FROM operator_auth WHERE id = 1`)
	return scanOperatorAuth(row, "read operator auth")
}

// SetOperatorAuth inserts or updates the operator authentication record (id = 1).
// On update, the original created_at timestamp is preserved.
func (tx *Tx) SetOperatorAuth(a OperatorAuth) (OperatorAuth, error) {
	row := tx.tx.QueryRowContext(tx.ctx, `INSERT INTO operator_auth (id, `+operatorAuthColumns+`)
		VALUES (1, ?, ?, ?, ?, ?, ?)
		ON CONFLICT (id) DO UPDATE SET
			password_hash = excluded.password_hash,
			argon_time    = excluded.argon_time,
			argon_memory  = excluded.argon_memory,
			argon_threads = excluded.argon_threads,
			updated_at    = excluded.updated_at
		RETURNING `+operatorAuthColumns,
		a.PasswordHash, a.ArgonTime, a.ArgonMemory, a.ArgonThreads, toMilli(a.CreatedAt), toMilli(a.UpdatedAt))
	return scanOperatorAuth(row, "set operator auth")
}

func scanOperatorAuth(row scanner, what string) (OperatorAuth, error) {
	var a OperatorAuth
	var created, updated int64
	if err := row.Scan(&a.PasswordHash, &a.ArgonTime, &a.ArgonMemory, &a.ArgonThreads, &created, &updated); err != nil {
		return OperatorAuth{}, typed(err, what)
	}
	a.CreatedAt, a.UpdatedAt = fromMilli(created), fromMilli(updated)
	return a, nil
}

// CreateDashboardSession inserts s with a new ds_ id and returns it as stored.
// A duplicate TokenHash returns ErrConflict.
func (tx *Tx) CreateDashboardSession(s DashboardSession) (DashboardSession, error) {
	id, err := newID(tx.rand, "ds_")
	if err != nil {
		return DashboardSession{}, err
	}
	row := tx.tx.QueryRowContext(tx.ctx, `INSERT INTO dashboard_sessions (`+dashboardSessionColumns+`)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING `+dashboardSessionColumns,
		id, s.TokenHash, toMilli(s.CreatedAt), toMilli(s.LastUsedAt), toMilli(s.IdleUntil), toMilli(s.ExpiresAt),
		s.Remembered, nullMilli(s.ElevatedUntil), s.Client, s.ClientIP, nullMilli(s.RevokedAt))
	return scanDashboardSession(row, "create dashboard session")
}

// DashboardSession returns the dashboard session with id, or ErrNotFound.
func (tx *Tx) DashboardSession(id string) (DashboardSession, error) {
	row := tx.tx.QueryRowContext(tx.ctx, `SELECT `+dashboardSessionColumns+` FROM dashboard_sessions WHERE id = ?`, id)
	return scanDashboardSession(row, "dashboard session "+id)
}

// DashboardSessionByHash returns the dashboard session matching hash, or ErrNotFound.
func (tx *Tx) DashboardSessionByHash(hash []byte) (DashboardSession, error) {
	row := tx.tx.QueryRowContext(tx.ctx, `SELECT `+dashboardSessionColumns+` FROM dashboard_sessions WHERE token_hash = ?`, hash)
	return scanDashboardSession(row, "dashboard session by hash")
}

// ListActiveDashboardSessions returns all non-revoked sessions that have not
// reached idle or absolute expiry at now, newest first.
func (tx *Tx) ListActiveDashboardSessions(now time.Time) ([]DashboardSession, error) {
	nowMS := toMilli(now)
	rows, err := tx.tx.QueryContext(tx.ctx, `SELECT `+dashboardSessionColumns+` FROM dashboard_sessions
		WHERE revoked_at IS NULL AND expires_at > ? AND idle_until > ?
		ORDER BY created_at DESC, id DESC`, nowMS, nowMS)
	if err != nil {
		return nil, typed(err, "list active dashboard sessions")
	}
	defer rows.Close()
	var out []DashboardSession
	for rows.Next() {
		s, err := scanDashboardSession(rows, "list active dashboard sessions")
		if err != nil {
			return nil, err
		}
		out = append(out, s)
	}
	if err := rows.Err(); err != nil {
		return nil, typed(err, "list active dashboard sessions")
	}
	return out, nil
}

// TouchDashboardSession updates last_used_at and idle_until for a live session.
// A missing or revoked session returns ErrNotFound.
func (tx *Tx) TouchDashboardSession(id string, lastUsedAt, idleUntil time.Time) (DashboardSession, error) {
	var before int64
	if tx.watched {
		var err error
		if before, err = rowsChanged(tx.ctx, tx.tx); err != nil {
			return DashboardSession{}, typed(err, "touch dashboard session "+id)
		}
	}
	row := tx.tx.QueryRowContext(tx.ctx, `UPDATE dashboard_sessions
		SET last_used_at = ?, idle_until = ?
		WHERE id = ? AND revoked_at IS NULL
		RETURNING `+dashboardSessionColumns,
		toMilli(lastUsedAt), toMilli(idleUntil), id)
	out, err := scanDashboardSession(row, "touch dashboard session "+id)
	if tx.watched {
		if after, rerr := rowsChanged(tx.ctx, tx.tx); rerr == nil {
			tx.ignoredChanges += after - before
		}
	}
	return out, err
}

// ElevateDashboardSession sets elevated_until for a live session.
// A missing or revoked session returns ErrNotFound.
func (tx *Tx) ElevateDashboardSession(id string, elevatedUntil time.Time) (DashboardSession, error) {
	row := tx.tx.QueryRowContext(tx.ctx, `UPDATE dashboard_sessions
		SET elevated_until = ?
		WHERE id = ? AND revoked_at IS NULL
		RETURNING `+dashboardSessionColumns,
		toMilli(elevatedUntil), id)
	return scanDashboardSession(row, "elevate dashboard session "+id)
}

// RevokeDashboardSession revokes a live session at time at.
// A missing or already revoked session returns ErrNotFound.
func (tx *Tx) RevokeDashboardSession(id string, at time.Time) (DashboardSession, error) {
	row := tx.tx.QueryRowContext(tx.ctx, `UPDATE dashboard_sessions
		SET revoked_at = ?
		WHERE id = ? AND revoked_at IS NULL
		RETURNING `+dashboardSessionColumns,
		toMilli(at), id)
	return scanDashboardSession(row, "revoke dashboard session "+id)
}

// RevokeAllDashboardSessions revokes every live session at time at and returns their ids.
func (tx *Tx) RevokeAllDashboardSessions(at time.Time) ([]string, error) {
	return tx.idsQuery("revoke all dashboard sessions",
		`UPDATE dashboard_sessions SET revoked_at = ? WHERE revoked_at IS NULL RETURNING id`,
		toMilli(at))
}

// RevokeOtherDashboardSessions revokes every live session except keepID at time at and returns their ids.
func (tx *Tx) RevokeOtherDashboardSessions(keepID string, at time.Time) ([]string, error) {
	return tx.idsQuery("revoke other dashboard sessions",
		`UPDATE dashboard_sessions SET revoked_at = ? WHERE id <> ? AND revoked_at IS NULL RETURNING id`,
		toMilli(at), keepID)
}

// DeleteExpiredDashboardSessions deletes sessions whose idle or absolute expiry
// has passed at now and returns their ids.
func (tx *Tx) DeleteExpiredDashboardSessions(now time.Time) ([]string, error) {
	nowMS := toMilli(now)
	return tx.idsQuery("delete expired dashboard sessions",
		`DELETE FROM dashboard_sessions WHERE expires_at <= ? OR idle_until <= ? RETURNING id`,
		nowMS, nowMS)
}

func scanDashboardSession(row scanner, what string) (DashboardSession, error) {
	var s DashboardSession
	var created, lastUsed, idleUntil, expiresAt int64
	var elevated, revoked sql.NullInt64
	if err := row.Scan(&s.ID, &s.TokenHash, &created, &lastUsed, &idleUntil, &expiresAt,
		&s.Remembered, &elevated, &s.Client, &s.ClientIP, &revoked); err != nil {
		return DashboardSession{}, typed(err, what)
	}
	s.CreatedAt = fromMilli(created)
	s.LastUsedAt = fromMilli(lastUsed)
	s.IdleUntil = fromMilli(idleUntil)
	s.ExpiresAt = fromMilli(expiresAt)
	s.ElevatedUntil = timeOf(elevated)
	s.RevokedAt = timeOf(revoked)
	return s, nil
}

// CreateSetupToken inserts t with a new st_ id and returns it as stored.
// A duplicate TokenHash returns ErrConflict.
func (tx *Tx) CreateSetupToken(t SetupToken) (SetupToken, error) {
	id, err := newID(tx.rand, "st_")
	if err != nil {
		return SetupToken{}, err
	}
	row := tx.tx.QueryRowContext(tx.ctx, `INSERT INTO setup_tokens (`+setupTokenColumns+`)
		VALUES (?, ?, ?, ?, ?, ?) RETURNING `+setupTokenColumns,
		id, t.TokenHash, t.Purpose, toMilli(t.CreatedAt), toMilli(t.ExpiresAt), nullMilli(t.ConsumedAt))
	return scanSetupToken(row, "create setup token")
}

// SetupTokenByHash returns the setup token matching hash, or ErrNotFound.
func (tx *Tx) SetupTokenByHash(hash []byte) (SetupToken, error) {
	row := tx.tx.QueryRowContext(tx.ctx, `SELECT `+setupTokenColumns+` FROM setup_tokens WHERE token_hash = ?`, hash)
	return scanSetupToken(row, "setup token by hash")
}

// ConsumeSetupToken atomically marks an unconsumed, unexpired token consumed at time at.
// Returns ErrNotFound if the token is missing, already consumed, or expired.
func (tx *Tx) ConsumeSetupToken(id string, at time.Time) (SetupToken, error) {
	atMS := toMilli(at)
	row := tx.tx.QueryRowContext(tx.ctx, `UPDATE setup_tokens
		SET consumed_at = ?
		WHERE id = ? AND consumed_at IS NULL AND expires_at > ?
		RETURNING `+setupTokenColumns,
		atMS, id, atMS)
	return scanSetupToken(row, "consume setup token "+id)
}

// ConsumePendingSetupTokens marks any remaining unconsumed setup tokens as consumed at time at.
func (tx *Tx) ConsumePendingSetupTokens(at time.Time) (int64, error) {
	return tx.deleted("consume pending setup tokens",
		`UPDATE setup_tokens SET consumed_at = ? WHERE consumed_at IS NULL`, toMilli(at))
}

// DeleteExpiredSetupTokens deletes setup tokens expired at or before now.
func (tx *Tx) DeleteExpiredSetupTokens(now time.Time) (int64, error) {
	return tx.deleted("delete expired setup tokens",
		`DELETE FROM setup_tokens WHERE expires_at <= ?`, toMilli(now))
}

func scanSetupToken(row scanner, what string) (SetupToken, error) {
	var t SetupToken
	var created, expires int64
	var consumed sql.NullInt64
	if err := row.Scan(&t.ID, &t.TokenHash, &t.Purpose, &created, &expires, &consumed); err != nil {
		return SetupToken{}, typed(err, what)
	}
	t.CreatedAt = fromMilli(created)
	t.ExpiresAt = fromMilli(expires)
	t.ConsumedAt = timeOf(consumed)
	return t, nil
}

func (tx *Tx) idsQuery(what, query string, args ...any) ([]string, error) {
	rows, err := tx.tx.QueryContext(tx.ctx, query, args...)
	if err != nil {
		return nil, typed(err, what)
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, typed(err, what)
		}
		ids = append(ids, id)
	}
	if err := rows.Err(); err != nil {
		return nil, typed(err, what)
	}
	return ids, nil
}

package store

import (
	"context"
	"database/sql"
)

// schema0004 adds browser-native operator authentication, persistent dashboard
// sessions, and single-use setup/reset tokens (#250).
const schema0004 = `
CREATE TABLE operator_auth (
	id            INTEGER PRIMARY KEY CHECK (id = 1),
	password_hash TEXT    NOT NULL,
	argon_time    INTEGER NOT NULL,
	argon_memory  INTEGER NOT NULL,
	argon_threads INTEGER NOT NULL,
	created_at    INTEGER NOT NULL,
	updated_at    INTEGER NOT NULL
) STRICT;

CREATE TABLE dashboard_sessions (
	id             TEXT    PRIMARY KEY,
	token_hash     BLOB    NOT NULL UNIQUE,
	created_at     INTEGER NOT NULL,
	last_used_at   INTEGER NOT NULL,
	idle_until     INTEGER NOT NULL,
	expires_at     INTEGER NOT NULL,
	remembered     INTEGER NOT NULL DEFAULT 0 CHECK (remembered IN (0, 1)),
	elevated_until INTEGER,
	client         TEXT    NOT NULL DEFAULT '',
	client_ip      TEXT    NOT NULL DEFAULT '',
	revoked_at     INTEGER
) STRICT;
CREATE INDEX dashboard_sessions_active ON dashboard_sessions (revoked_at, expires_at);

CREATE TABLE setup_tokens (
	id          TEXT    PRIMARY KEY,
	token_hash  BLOB    NOT NULL UNIQUE,
	purpose     TEXT    NOT NULL CHECK (purpose IN ('setup', 'reset')),
	created_at  INTEGER NOT NULL,
	expires_at  INTEGER NOT NULL,
	consumed_at INTEGER
) STRICT;
`

// migrate0004 creates the browser authentication and session tables.
func migrate0004(ctx context.Context, tx *sql.Tx, _ migrationEnv) error {
	_, err := tx.ExecContext(ctx, schema0004)
	return err
}

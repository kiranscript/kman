package store

import (
	"context"
	"database/sql"
)

// schema0004 gives events unproven (#220): 1 for a refused request that named a
// key without a working secret, which anyone who knows the key's id can send,
// and NULL for every other event, including all stored before it existed. The
// events stay in the table, where the key's feed shows them. The callers and the
// client addresses of a key leave them out, so that one id sent from many
// programs and addresses cannot push the callers that used the key off its
// pages; caller_buckets never counts them.
const schema0004 = `
ALTER TABLE events ADD COLUMN unproven INTEGER CHECK (unproven IS NULL OR unproven = 1);
`

// migrate0004 adds events.unproven.
func migrate0004(ctx context.Context, tx *sql.Tx, _ migrationEnv) error {
	_, err := tx.ExecContext(ctx, schema0004)
	return err
}

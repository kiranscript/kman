package dashboard

import (
	"context"

	"github.com/kiranscript/kman/internal/admin"
)

// What the key pages may call (ADR 0016), besides what the incident pages
// already do: a key's reads and creating a key.
func init() {
	allowedCommands = append(allowedCommands,
		"CreateKey", "KeyCallers", "KeyRotations", "ListKnownSources",
		"DisableKey", "EnableKey", "RevokeKey", "RotateKey", "GetCanary", "GetKey", "ListIncidents", "ListKeys", "ListUpstreams", "Places",
	)
	changingCommands = append(changingCommands, "CreateKey")
}

func (a readsOnly) CreateKey(context.Context, admin.CreateKeyRequest) (admin.CreatedKey, error) {
	a.t.Error("read request tried to create a key")
	return admin.CreatedKey{}, nil
}

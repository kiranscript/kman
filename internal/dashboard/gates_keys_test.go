package dashboard

import (
	"context"

	"github.com/kiranscript/kman/internal/admin"
)

// What the key pages may call (ADR 0016), besides what the incident pages
// already do: a key's reads and creating a key.
func init() {
	allowedCommands = append(allowedCommands,
		"CreateKey", "KeyCallers", "PreviewKeyPolicy", "KeyRotations", "ListKnownSources",
		"DisableKey", "EnableKey", "RevokeKey", "RotateKey", "UpdateKey", "GetCanary", "GetKey", "ListIncidents", "ListKeys", "ListUpstreams", "Places",
	)
	changingCommands = append(changingCommands, "CreateKey", "UpdateKey")
}

func (a readsOnly) CreateKey(context.Context, admin.CreateKeyRequest) (admin.CreatedKey, error) {
	a.t.Error("read request tried to create a key")
	return admin.CreatedKey{}, nil
}

func (a readsOnly) UpdateKey(context.Context, admin.KeyUpdate) (admin.Key, error) {
	a.t.Error("read request tried to update a key")
	return admin.Key{}, nil
}

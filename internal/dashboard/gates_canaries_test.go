package dashboard

import (
	"context"

	"github.com/kiranscript/kman/internal/admin"
)

// What the pages of canaries and known sources may call (ADR 0016), besides what
// the key pages already do.
func init() {
	allowedCommands = append(allowedCommands,
		"AddKnownSource", "ListCanaries", "ListKeys", "ListKnownSources", "RemoveKnownSource",
	)
	changingCommands = append(changingCommands, "AddKnownSource", "RemoveKnownSource")
}

func (a readsOnly) AddKnownSource(context.Context, admin.AddKnownSourceRequest) (admin.KnownSource, error) {
	a.t.Error("read request tried to add a known source")
	return admin.KnownSource{}, nil
}
func (a readsOnly) RemoveKnownSource(context.Context, admin.KnownSourceRef) (admin.KnownSource, error) {
	a.t.Error("read request tried to remove a known source")
	return admin.KnownSource{}, nil
}

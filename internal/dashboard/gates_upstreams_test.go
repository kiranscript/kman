package dashboard

import (
	"context"

	"github.com/kiranscript/kman/internal/admin"
)

// What the upstream pages may call (ADR 0016): reading the upstreams and the
// presets, adding an upstream and a credential, and a credential compromise.
// Nothing changes or removes an upstream or a credential.
func init() {
	allowedCommands = append(allowedCommands, "AddCredential", "AddUpstream", "CompromiseCredential", "CreateKey", "Events", "GetUpstream", "ListKeys", "ListPresets", "ListUpstreams")
	changingCommands = append(changingCommands, "AddCredential", "AddUpstream")
}

func (a readsOnly) AddUpstream(context.Context, admin.AddUpstreamRequest) (admin.Upstream, error) {
	a.t.Error("read request tried to add an upstream")
	return admin.Upstream{}, nil
}
func (a readsOnly) AddCredential(context.Context, admin.AddCredentialRequest) (admin.Credential, error) {
	a.t.Error("read request tried to add a credential")
	return admin.Credential{}, nil
}

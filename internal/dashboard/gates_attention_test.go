package dashboard

import (
	"context"

	"github.com/kiranscript/kman/internal/admin"
)

// What Needs attention and the incident pages may call (ADR 0016): reads, the
// answers to an incident, a key's actions and credential compromise.
func init() {
	allowedCommands = append(allowedCommands,
		"Events", "GetCanary", "GetIncident", "GetKey", "ListCanaries", "ListChannels", "ListIncidents", "ListKeys", "ListPrices", "ListUpstreams", "Places",
		"PriceDataStatus",
		"AckIncident", "CompromiseCredential", "DisableKey", "EnableKey", "ResolveIncident", "RevokeKey", "RotateKey", "ThisWasMe",
	)
	changingCommands = append(changingCommands,
		"AckIncident", "CompromiseCredential", "DisableKey", "EnableKey", "ResolveIncident", "RevokeKey", "RotateKey", "ThisWasMe",
	)
}

func (a readsOnly) AckIncident(context.Context, admin.IncidentRef) (admin.Incident, error) {
	a.t.Error("read request tried to acknowledge an incident")
	return admin.Incident{}, nil
}
func (a readsOnly) ResolveIncident(context.Context, admin.ResolveIncidentRequest) (admin.Incident, error) {
	a.t.Error("read request tried to resolve an incident")
	return admin.Incident{}, nil
}
func (a readsOnly) ThisWasMe(context.Context, admin.ThisWasMeRequest) (admin.ThisWasMeResult, error) {
	a.t.Error("read request tried to answer an incident")
	return admin.ThisWasMeResult{}, nil
}
func (a readsOnly) DisableKey(context.Context, admin.ContainKeyRequest) (admin.Key, error) {
	a.t.Error("read request tried to disable a key")
	return admin.Key{}, nil
}
func (a readsOnly) EnableKey(context.Context, admin.KeyRef) (admin.Key, error) {
	a.t.Error("read request tried to enable a key")
	return admin.Key{}, nil
}
func (a readsOnly) RevokeKey(context.Context, admin.ContainKeyRequest) (admin.Key, error) {
	a.t.Error("read request tried to revoke a key")
	return admin.Key{}, nil
}
func (a readsOnly) RotateKey(context.Context, admin.RotateKeyRequest) (admin.RotatedKey, error) {
	a.t.Error("read request tried to rotate a key")
	return admin.RotatedKey{}, nil
}
func (a readsOnly) CompromiseCredential(context.Context, admin.CompromiseCredentialRequest) (admin.CompromisedCredential, error) {
	a.t.Error("read request tried to replace a credential")
	return admin.CompromisedCredential{}, nil
}

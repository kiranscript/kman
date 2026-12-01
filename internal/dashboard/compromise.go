package dashboard

// Credential compromise, for every page that offers it: the response to a
// leaked provider key.

import (
	"context"
	"net/url"
	"slices"
	"strconv"
	"strings"

	"github.com/kiranscript/kman/internal/admin"
)

// compromiseAdmin names the commands a compromise uses.
type compromiseAdmin interface {
	CompromiseCredential(context.Context, admin.CompromiseCredentialRequest) (admin.CompromisedCredential, error)
	Places(context.Context, admin.PlaceQuery) (admin.KeyPlaces, error)
}

// A compromiseTarget is a credential a compromise is confirmed for, and where.
type compromiseTarget struct {
	credential admin.Credential
	// keys are all the install's: those on the credential and not revoked are
	// rotated.
	keys     []admin.Key
	incident int64
	// path opens the confirmation and takes it by POST; back is the pane it is
	// opened over.
	path, back string
	// secretProblem is what is wrong with the new key just typed.
	secretProblem string
}

func compromiseConfirmation(t compromiseTarget) confirmation {
	var rotated []string
	for _, k := range t.keys {
		if k.CredentialID == t.credential.ID && k.Status != admin.KeyRevoked {
			rotated = append(rotated, keyLabel(k.Name, k.ID))
		}
	}
	slices.Sort(rotated)
	name := t.credential.Name
	c := confirmation{id: "compromise", title: "Replace the leaked credential " + name + "?", action: t.path, cancel: t.back, danger: true,
		typedName: name, needScript: true, command: cmdCompromise(name, t.incident), asked: true,
		commandNote: "The command asks for the new key: a secret is never part of a command.",
		fields:      compromiseFields(t.incident, t.credential.Upstream, t.secretProblem),
		first:       "Revoke the leaked key at the provider first. That is what stops whoever has it: until you do, it still works there."}
	c.does = []string{"Replaces the key kman holds for " + name + " with the new one you give here."}
	switch len(rotated) {
	case 0:
		c.does = append(c.does, "No virtual key uses it, so none is rotated.")
		c.submit = "Replace credential"
	default:
		c.does = append(c.does, "Rotates the "+counted(len(rotated), "virtual key")+" on it at once, with no grace period: "+strings.Join(rotated, ", ")+".",
			"Shows each new secret once.")
		c.submit = "Replace credential and rotate " + counted(len(rotated), "key")
	}
	if t.incident != 0 {
		c.does = append(c.does, resolves(t.incident))
	}
	c.spares = []string{"Nothing at the provider: revoke the leaked key there yourself, before this.", "Revoked keys stay revoked, and canaries are not touched.",
		"Each key keeps its id, policy, spend and history."}
	c.undo = "The old secrets stop working at once and cannot be brought back."
	return c
}

// compromise replaces a leaked credential with the form's new secret, once its
// name has been typed. It returns the modal of the rotated keys' new secrets,
// nil when no key used the credential. The credential given is never returned.
func (s *Server) compromise(ctx context.Context, credential admin.Credential, form url.Values, incident int64, seen []string) (*secretView, error) {
	if err := typedName(form, credential.Name); err != nil {
		return nil, err
	}
	secret := strings.TrimSpace(form.Get("secret"))
	if secret == "" {
		return nil, formError("Paste the new key you made at the provider. Nothing was changed.")
	}
	got, err := s.auth.CompromiseCredential(ctx, admin.CompromiseCredentialRequest{Ref: credential.ID, Secret: admin.Secret(secret), IncidentID: incident})
	if err != nil || len(got.RotatedKeys) == 0 {
		return nil, err
	}
	n := len(got.RotatedKeys)
	v := &secretView{title: "New secrets for " + counted(n, "key") + " on " + got.Credential.Name,
		note: "The old secrets stopped working at once. Give each app its new one."}
	if n > 1 {
		v.note += " Save all " + strconv.Itoa(n) + " before you close this."
	}
	for _, r := range got.RotatedKeys {
		label := keyLabel(r.Key.Name, r.Key.ID)
		if r.Key.Status == admin.KeyDisabled {
			label += " (disabled)"
		}
		v.secrets = append(v.secrets, shownSecret{name: label, value: string(r.Secret), about: s.apps(ctx, r.Key, r.SDKEnv, seen)})
	}
	return v, nil
}

package dashboard

// The confirmations and changes of a key's actions, for every page that offers
// them: disable, enable, rotate and revoke.

import (
	"context"
	"slices"
	"strconv"
	"strings"

	"github.com/a-h/templ"

	"github.com/kiranscript/kman/internal/admin"
)

// keyActionsAdmin names the commands a key's actions use.
type keyActionsAdmin interface {
	DisableKey(context.Context, admin.ContainKeyRequest) (admin.Key, error)
	EnableKey(context.Context, admin.KeyRef) (admin.Key, error)
	RevokeKey(context.Context, admin.ContainKeyRequest) (admin.Key, error)
	RotateKey(context.Context, admin.RotateKeyRequest) (admin.RotatedKey, error)
	Places(context.Context, admin.PlaceQuery) (admin.KeyPlaces, error)
}

// A keyTarget is a key an action is confirmed for, and where.
type keyTarget struct {
	key admin.Key
	// planted is where a canary was planted, empty for another key.
	planted string
	// incident is what the action is done for, 0 for none.
	incident int64
	// path opens the confirmation and takes it by POST; back is the pane it is
	// opened over.
	path, back string
}

func (t keyTarget) label() string { return admin.KeyLabel(t.key.Name, t.planted, t.key.ID) }

// canaryName follows the word canary in a sentence that names one.
func (t keyTarget) canaryName() string {
	return admin.NameAfterCanary(t.key.Name, t.planted, t.key.ID)
}

// confirmation is a confirmation of an action on the key.
func (t keyTarget) confirmation(id string) confirmation {
	return confirmation{id: id, action: t.path, cancel: t.back, fields: forIncidentField(t.incident), asked: true}
}

func resolves(incident int64) string {
	return "Resolves incident " + strconv.FormatInt(incident, 10) + " as confirmed."
}

func disableConfirmation(t keyTarget) confirmation {
	c := t.confirmation("disable")
	c.title, c.submit, c.danger = "Disable "+t.label()+"?", "Disable key", true
	c.does = []string{"Refuses every request with this key from the next one on."}
	c.spares = []string{"The key, its secret, its policy, its spend and its history stay.", "Other keys and the credential are not touched."}
	if t.incident != 0 {
		c.spares = append(c.spares, "The incident stays open.")
	}
	c.undoable, c.undo = true, "Enable the key again whenever you like."
	c.command = cmdDisableKey(t.key.ID, t.incident)
	return c
}

func enableConfirmation(t keyTarget) confirmation {
	c := t.confirmation("enable")
	c.fields, c.title, c.submit = nil, "Enable "+t.label()+"?", "Enable key"
	c.does = []string{"Lets the key work again from the next request, for whoever holds its secret."}
	if t.key.Expired {
		c.does = []string{"Removes the disable. The key has expired, so it stays refused."}
	}
	c.spares = []string{"Its secret does not change: if it leaked, rotate or revoke it instead.", "The key’s policy, spend and history stay."}
	c.undoable, c.undo = true, "Disable the key again."
	c.command = cmdEnableKey(t.key.ID)
	return c
}

// A graceChoice is how long the old secret of a rotated key keeps working.
type graceChoice struct {
	flag, label, words string
	seconds            int64
}

// graceChoices are those a rotation offers; the first, none, is what a leak
// calls for.
var graceChoices = []graceChoice{
	{"", "Stop it at once", "", 0},
	{"1h", "1 hour", "1 hour", 3600},
	{"24h", "24 hours", "24 hours", 24 * 3600},
	{"7d", "7 days", "7 days", 7 * 24 * 3600},
}

// rotateConfirmation confirms a rotation with the grace period named. The path
// followed by a grace period's flag chooses it.
func rotateConfirmation(t keyTarget, grace string) confirmation {
	chosen := graceChoices[max(0, slices.IndexFunc(graceChoices, func(g graceChoice) bool { return g.flag == grace }))]
	var picks []choice
	for _, g := range graceChoices {
		path := t.path
		if g.flag != "" {
			path += "/" + g.flag
		}
		picks = append(picks, choice{label: g.label, path: path, chosen: g == chosen})
	}
	if chosen.flag != "" {
		t.path += "/" + chosen.flag
	}
	c := t.confirmation("rotate")
	c.choices = choices("The old secret", picks)
	c.title, c.submit, c.danger = "Rotate "+t.label()+"?", "Rotate key", chosen.flag == ""
	c.does = []string{"Gives the key a new secret, shown to you once."}
	if chosen.flag == "" {
		c.does = append(c.does, "The old secret stops working at the next request: apps need the new one now.")
	} else {
		c.does = append(c.does, "The old secret keeps working for "+chosen.words+", for whoever holds it, so that apps can move over.")
	}
	c.spares = []string{"The key id, policy, spend and history stay.", "Other keys and the credential are not touched."}
	if t.key.Status == admin.KeyDisabled {
		c.spares = append(c.spares, "The key stays disabled until you enable it.")
	}
	if t.key.Expired {
		c.spares = append(c.spares, "The key has expired: the new secret is refused too, until you give it more time.")
	}
	if t.incident != 0 {
		c.does = append(c.does, resolves(t.incident))
	}
	c.undo = "The old secret cannot be brought back."
	c.command = cmdRotateKey(t.key.ID, chosen.flag, t.incident)
	c.needScript = true
	return c
}

func revokeConfirmation(t keyTarget) confirmation {
	if t.key.Kind == canaryKind {
		return revokeCanaryConfirmation(t)
	}
	c := t.confirmation("revoke")
	c.title, c.submit, c.danger = "Revoke "+t.label()+"?", "Revoke permanently", true
	c.does = []string{"Ends the key for good: every request with it is refused.", "Apps that use it need a new key."}
	if t.incident != 0 {
		c.does = append(c.does, resolves(t.incident))
	}
	c.spares = []string{"Its history and spend stay.", "Other keys on the credential keep working.", "The real credential at the provider is not touched."}
	c.undo = "A revoked key can never be enabled again."
	c.command = cmdRevokeKey(t.key.ID, t.incident)
	c.typedName = t.label()
	return c
}

// rotate rotates a key and returns the show-once modal of its new secret. seen
// are programs to mark as the incident's.
func (s *Server) rotate(ctx context.Context, key admin.Key, grace string, incident int64, seen []string) (*secretView, error) {
	i := slices.IndexFunc(graceChoices, func(g graceChoice) bool { return g.flag == grace })
	if i < 0 {
		return nil, formError("That is not a grace period kman’s pages offer.")
	}
	got, err := s.auth.RotateKey(ctx, admin.RotateKeyRequest{ID: key.ID, GraceSeconds: graceChoices[i].seconds, IncidentID: incident})
	if err != nil {
		return nil, err
	}
	note := "The old secret stopped working at once. Give the new one to every app that used it."
	if until := got.PreviousValidUntil; until != nil {
		note = "The old secret keeps working until " + exactTime(*until) + ". Give the new one to every app that used it before then."
	}
	if got.Key.Status == admin.KeyDisabled {
		note += " The key is still disabled: enable it, or the new secret is refused too."
	}
	label := admin.KeyLabel(got.Key.Name, "", got.Key.ID)
	return &secretView{title: "New secret for " + label, note: note,
		secrets: []shownSecret{{name: label, value: string(got.Secret), about: s.apps(ctx, got.Key, got.SDKEnv, seen)}}}, nil
}

// apps says what kman knows of the apps that use a key: its note and tags, the
// programs seen calling it, and where an SDK reads it from. kman keeps no list
// of apps.
func (s *Server) apps(ctx context.Context, key admin.Key, sdkEnv string, seen []string) templ.Component {
	var programs []string
	places, err := s.auth.Places(ctx, admin.PlaceQuery{ID: key.ID, Kind: "client"})
	if err != nil {
		// The secret must be shown whatever else fails.
		s.log.Error("dashboard could not read the programs a key was used by")
	}
	// A program that only ever came without a working secret is not one of the
	// key's: anyone who knows the key's id can send one.
	used := slices.DeleteFunc(places.Places, func(p admin.Place) bool { return p.Requests == 0 && p.Refused == p.WithoutSecret })
	for _, p := range used[:min(len(used), shownPrograms)] {
		name := p.Value
		if slices.Contains(seen, name) {
			name += " (seen in this incident)"
		}
		programs = append(programs, name)
	}
	var facts [][2]string
	for _, f := range [][2]string{
		{"Note", key.Note}, {"Tags", strings.Join(key.Tags, ", ")}, {"Programs seen using it", strings.Join(programs, ", ")},
		{"SDKs read it from", sdkEnv},
	} {
		if f[1] != "" {
			facts = append(facts, f)
		}
	}
	return appFacts(facts, key.Note == "" && len(key.Tags) == 0 && len(programs) == 0)
}

// shownPrograms bounds the programs a modal names, the most recently seen first.
const shownPrograms = 8

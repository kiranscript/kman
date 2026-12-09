package dashboard

// A key's page (SPEC §13): one long page, led by what matters most for watching
// it. /ui/keys/<id> is its address, by key id, which never changes; a path
// below it is the same page with one action's confirmation open.

import (
	"context"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/a-h/templ"

	"github.com/kiranscript/kman/internal/admin"
)

// keyPageAdmin names the commands a key's page reads with, and those of the
// actions it offers.
type keyPageAdmin interface {
	ListKeys(context.Context, admin.KeyQuery) (admin.KeyList, error)
	ListUpstreams(context.Context) (admin.UpstreamList, error)
	ListIncidents(context.Context, admin.IncidentQuery) (admin.IncidentList, error)
	GetKey(context.Context, admin.KeyRef) (admin.Key, error)
	UpdateKey(context.Context, admin.KeyUpdate) (admin.Key, error)
	policyPreviewer
	GetIncident(context.Context, admin.IncidentRef) (admin.IncidentDetail, error)
	GetCanary(context.Context, admin.CanaryRef) (admin.Canary, error)
	Places(context.Context, admin.PlaceQuery) (admin.KeyPlaces, error)
	KeyCallers(context.Context, admin.KeyRef) (admin.KeyCallers, error)
	KeyRotations(context.Context, admin.KeyRef) (admin.KeyRotations, error)
	ListKnownSources(context.Context, admin.KnownSourceQuery) (admin.KnownSourceList, error)
	keyActionsAdmin
}

type keyPage struct {
	key    admin.Key
	canary *admin.Canary // set for a canary, which has a page of its own
	// upstream is the key's, empty once it is deleted.
	upstream  admin.Upstream
	incidents admin.IncidentList // newest first
	places    admin.KeyPlaces
	callers   admin.KeyCallers
	rotations admin.KeyRotations
	known     []admin.KnownSource
	policy    keyPolicy
	now       time.Time
	risked    []admin.KeyRisk
	riskErr   error // why risked is not known
	// open is the action whose confirmation is shown, and option the choice made
	// in it.
	open, option string
	// refused says why the change just asked for was not made.
	refused *failure
}

// shownIncidents is how many of a key's incidents its page lists.
const shownIncidents = 10

func (p *keyPage) path() string  { return keyPath(p.key.ID) }
func (p *keyPage) label() string { return admin.KeyLabel(p.key.Name, p.planted(), p.key.ID) }

// planted is where a canary's page says it was planted, empty for another key.
func (p *keyPage) planted() string {
	if p.canary == nil {
		return ""
	}
	return p.canary.Planted
}
func (p *keyPage) state() state { return keyState(p.key) }

// metered says kman knows what the key's requests cost.
func (p *keyPage) metered() bool { return p.upstream.ID == "" || p.upstream.Metered() }

// openIncident is the key's unresolved incident, of which there is at most one.
func (p *keyPage) openIncident() *admin.Incident {
	i := slices.IndexFunc(p.incidents.Incidents, func(i admin.Incident) bool { return i.State != admin.IncidentResolved })
	if i < 0 {
		return nil
	}
	return &p.incidents.Incidents[i]
}

// forIncident is the incident an action here is done for, 0 for none: the open
// one, so that its timeline shows the action.
func (p *keyPage) forIncident() int64 {
	if i := p.openIncident(); i != nil {
		return i.ID
	}
	return 0
}

// risks are why the key is at risk now. They are empty if they could not be
// worked out, which riskErr says.
func (p *keyPage) risks() []admin.KeyRisk { return p.risked }

func (s *Server) readKeyPage(ctx context.Context, id string) (*keyPage, error) {
	ref := admin.KeyRef{ID: id}
	p := &keyPage{now: clock(ctx)}
	var err error
	if p.key, err = s.auth.GetKey(ctx, ref); err != nil {
		return nil, err
	}
	if p.incidents, err = s.auth.ListIncidents(ctx, admin.IncidentQuery{Key: id, Limit: shownIncidents}); err != nil {
		return nil, err
	}
	if p.key.Kind == canaryKind {
		c, err := s.auth.GetCanary(ctx, admin.CanaryRef{ID: id})
		if err != nil {
			return nil, err
		}
		p.canary = &c
		return p, nil
	}
	if p.policy, err = readPolicy(p.key.Policy); err != nil {
		return nil, err
	}
	upstreams, err := s.auth.ListUpstreams(ctx)
	if err != nil {
		return nil, err
	}
	for _, u := range upstreams.Upstreams {
		if u.ID == p.key.UpstreamID {
			p.upstream = u
		}
	}
	if p.risked, p.riskErr = s.riskOf(p.key, p.metered(), p.now); p.riskErr != nil {
		s.log.Error("dashboard could not work out key risks", "route", "/ui/keys/")
	}
	if p.places, err = s.auth.Places(ctx, admin.PlaceQuery{ID: id}); err != nil {
		return nil, err
	}
	if p.callers, err = s.auth.KeyCallers(ctx, ref); err != nil {
		return nil, err
	}
	if p.rotations, err = s.auth.KeyRotations(ctx, ref); err != nil {
		return nil, err
	}
	known, err := s.auth.ListKnownSources(ctx, admin.KnownSourceQuery{Key: id})
	if err != nil {
		return nil, err
	}
	p.known = known.KnownSources
	return p, nil
}

// parseKeyPath reads /ui/keys/<id>[/<action>[/<option>]].
func parseKeyPath(path string) (id, action, option string, ok bool) {
	rest, ok := strings.CutPrefix(path, "/ui/keys/")
	parts := strings.Split(rest, "/")
	if !ok || len(parts) > 3 || parts[0] == "" {
		return "", "", "", false
	}
	id = parts[0]
	if len(parts) > 1 {
		action = parts[1]
		known, found := keyActions[action]
		if !found {
			return "", "", "", false
		}
		if len(parts) > 2 {
			option = parts[2]
			if !slices.Contains(known.options, option) {
				return "", "", "", false
			}
		}
	}
	return id, action, option, true
}

func missingKey() view {
	return view{title: "No such key", status: http.StatusNotFound, pane: errorState(failure{
		title:    "No such key",
		happened: "There is no key at this address.",
		next:     "Check the link, or look at the keys there are.",
		command:  cmdListKeys(),
		home:     true,
	})}
}

func (p *keyPage) view() view {
	return view{title: "Key " + visible(p.label()), pane: keyPane(p), path: p.path()}
}

func (s *Server) keyView(r *http.Request) (view, error) {
	if id, field, ok := editPath(r.URL.Path); ok {
		return s.editView(r, id, field)
	}
	id, action, option, ok := parseKeyPath(r.URL.Path)
	if !ok {
		return missingKey(), nil
	}
	p, err := s.readKeyPage(r.Context(), id)
	if isNotFound(err) {
		return missingKey(), nil
	} else if err != nil {
		return view{}, err
	}
	p.open, p.option = action, option
	return p.view(), nil
}

// keyUpdates are the parts of a key's page, kept current. A confirmation is not
// among them, so one that is open stays as it is.
func (s *Server) keyUpdates(ctx context.Context, path string) ([]update, error) {
	if id, _, ok := editPath(path); ok {
		return s.editUpdates(ctx, id)
	}
	id, _, _, ok := parseKeyPath(path)
	if !ok {
		return nil, nil
	}
	p, err := s.readKeyPage(ctx, id)
	if isNotFound(err) {
		return nil, nil
	} else if err != nil {
		return nil, err
	}
	var updates []update
	for _, region := range p.regions() {
		u, err := regionUpdate(ctx, region.id, region.content)
		if err != nil {
			return nil, err
		}
		updates = append(updates, u)
	}
	return updates, nil
}

// keyRecorded is the region of a canary's page that says what it recorded. It
// holds nothing to click, so it follows a use even with the pointer on it.
const keyRecorded = "key-recorded"

type region struct {
	id      string
	content templ.Component
}

// regions are the parts of the page, in order, after its head.
func (p *keyPage) regions() []region {
	head := region{"key-head", keyHead(p)}
	if p.canary != nil {
		return []region{head, {"key-incident", keyIncidentCallout(p)}, {"key-canary", canaryPlanted(p)}, {keyRecorded, canaryRecorded(p)}, {"key-canary-more", canaryMore(p)},
			{"key-incidents", keyIncidents(p)}}
	}
	return []region{head, {"key-incident", keyIncidentCallout(p)}, {"key-risks", keyRisks(p)}, {"key-used", keyPlaces(p)}, {"key-callers", keyCallers(p)},
		{"key-incidents", keyIncidents(p)}, {"key-spend", keySpend(p)}, {"key-policy", keyPolicySection(p)},
		{"key-known", keyKnown(p)}, {"key-rotations", keyRotations(p)}}
}

// --- Actions ------------------------------------------------------------------

// A keyAction is one action of a key's page: its confirmation, and the change
// its form asks for. incident is what the command is done for, as the form says.
type keyAction struct {
	label  string
	danger bool
	// options are the choices its path may name after it.
	options []string
	// secret says the change makes a secret.
	secret  bool
	confirm func(t keyTarget, option string) confirmation
	do      func(s *Server, ctx context.Context, p *keyPage, form url.Values, incident int64) (outcome, error)
}

var keyActions map[string]keyAction

func init() {
	keyActions = map[string]keyAction{
		"enable": {label: "Enable",
			confirm: func(t keyTarget, _ string) confirmation { return enableConfirmation(t) },
			do: func(s *Server, ctx context.Context, p *keyPage, _ url.Values, _ int64) (outcome, error) {
				_, err := s.auth.EnableKey(ctx, admin.KeyRef{ID: p.key.ID})
				return outcome{toast: "Key enabled."}, err
			},
		},
		"disable": {label: "Disable", danger: true,
			confirm: func(t keyTarget, _ string) confirmation { return disableConfirmation(t) },
			do: func(s *Server, ctx context.Context, p *keyPage, _ url.Values, incident int64) (outcome, error) {
				_, err := s.auth.DisableKey(ctx, admin.ContainKeyRequest{ID: p.key.ID, IncidentID: incident})
				return outcome{toast: "Key disabled. kman refuses it from the next request on."}, err
			},
		},
		"rotate": {label: "Rotate", options: []string{"1h", "24h", "7d"}, secret: true,
			confirm: rotateConfirmation,
			do: func(s *Server, ctx context.Context, p *keyPage, _ url.Values, incident int64) (outcome, error) {
				secrets, err := s.rotate(ctx, p.key, p.option, incident, nil)
				return outcome{secrets: secrets}, err
			},
		},
		"reset": {label: "Arm again",
			confirm: func(t keyTarget, _ string) confirmation { return resetConfirmation(t) },
			do: func(s *Server, ctx context.Context, p *keyPage, _ url.Values, _ int64) (outcome, error) {
				_, err := s.auth.ResetCanary(ctx, admin.CanaryRef{ID: p.key.ID})
				return outcome{toast: "Canary armed again. Its next use raises an alert."}, err
			},
		},
		"revoke": {label: "Revoke", danger: true,
			confirm: func(t keyTarget, _ string) confirmation { return revokeConfirmation(t) },
			do: func(s *Server, ctx context.Context, p *keyPage, form url.Values, incident int64) (outcome, error) {
				if err := typedName(form, admin.KeyLabel(p.key.Name, "", p.key.ID)); err != nil {
					return outcome{}, err
				}
				_, err := s.auth.RevokeKey(ctx, admin.ContainKeyRequest{ID: p.key.ID, IncidentID: incident})
				if p.canary != nil {
					return outcome{toast: "Canary revoked."}, err
				}
				return outcome{toast: "Key revoked."}, err
			},
		},
	}
}

// editable says the key's policy and expiry can be changed: a revoked key is
// over, and a canary is held to nothing.
func editable(k admin.Key) bool { return k.Kind != canaryKind && k.Status != admin.KeyRevoked }

// offers are the actions the key takes as it stands. A revoked key is over. A
// canary is armed again once it fired, or revoked: nothing else may change what
// its use looks like.
func (p *keyPage) offers() []string {
	switch {
	case p.key.Status == admin.KeyRevoked:
		return nil
	case p.canary != nil && p.canary.State == admin.CanaryFired:
		return []string{"reset", "revoke"}
	case p.canary != nil:
		return []string{"revoke"}
	case p.key.Status == admin.KeyDisabled:
		return []string{"enable", "rotate", "revoke"}
	}
	return []string{"disable", "rotate", "revoke"}
}

// confirmation is the open action's, if the key takes it as it stands.
func (p *keyPage) confirmation() *confirmation {
	if !slices.Contains(p.offers(), p.open) {
		return nil
	}
	// A rotation names its grace period itself.
	c := keyActions[p.open].confirm(keyTarget{key: p.key, planted: p.planted(), incident: p.forIncident(), path: p.path() + "/" + p.open, back: p.path()}, p.option)
	return &c
}

// keyChange takes the form of a confirmation.
func (s *Server) keyChange(w http.ResponseWriter, r *http.Request, _ admin.DashboardSession) {
	if id, field, ok := editPath(r.URL.Path); ok && field == "" {
		s.editChange(w, r, id)
		return
	}
	id, name, option, ok := parseKeyPath(r.URL.Path)
	if !ok || name == "" {
		s.respond(w, r, "keys", missingKey())
		return
	}
	action := keyActions[name]
	takeChange(s, w, r, change[*keyPage]{
		section: "keys", secret: action.secret, missing: missingKey,
		read: func(ctx context.Context) (*keyPage, error) { return s.readKeyPage(ctx, id) },
		do: func(ctx context.Context, p *keyPage, form url.Values) (outcome, error) {
			p.open, p.option = name, option
			incident, err := incidentField(form, p.forIncident())
			if err != nil {
				return outcome{}, err
			}
			return action.do(s, ctx, p, form, incident)
		},
		show: func(p *keyPage, refused *failure) view {
			p.refused = refused
			return p.view()
		},
	})
}

// refusedWithoutSecret says that some place has refusals of requests that named
// the key without a working secret.
func (p *keyPage) refusedWithoutSecret() bool {
	return slices.ContainsFunc(p.places.Places, func(s admin.Place) bool { return s.WithoutSecret > 0 })
}

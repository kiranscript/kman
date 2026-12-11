package dashboard

// The actions an incident's page offers, by the path under it that opens their
// confirmation and takes them by POST.

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"

	"github.com/kiranscript/kman/internal/admin"
)

// incidentActionsAdmin names the commands only an incident's page uses.
type incidentActionsAdmin interface {
	AckIncident(context.Context, admin.IncidentRef) (admin.Incident, error)
	ResolveIncident(context.Context, admin.ResolveIncidentRequest) (admin.Incident, error)
	ThisWasMe(context.Context, admin.ThisWasMeRequest) (admin.ThisWasMeResult, error)
}

// An incidentAction is one action: its confirmation, and the change its form
// asks for. incident is what the command is done for, as the form says.
type incidentAction struct {
	// options are the choices its path may name after it.
	options []string
	// secret says the change makes or takes a secret.
	secret  bool
	confirm func(p *incidentPage, t keyTarget) confirmation
	do      func(s *Server, ctx context.Context, p *incidentPage, form url.Values, incident int64) (outcome, error)
}

var incidentActions map[string]incidentAction

func init() {
	incidentActions = map[string]incidentAction{
		"acknowledge": {
			confirm: acknowledgeConfirmation,
			do: func(s *Server, ctx context.Context, p *incidentPage, _ url.Values, _ int64) (outcome, error) {
				_, err := s.auth.AckIncident(ctx, admin.IncidentRef{ID: p.id()})
				toast := "Acknowledged. Repeats stop alerting."
				if p.canary != nil {
					toast = "Acknowledged. " + p.canaryAlerts()
				}
				return outcome{toast: toast}, err
			},
		},
		"this-was-me": {options: []string{"every-key", "only"}, confirm: thisWasMeConfirmation, do: (*Server).thisWasMe},
		"disable": {
			confirm: func(_ *incidentPage, t keyTarget) confirmation { return disableConfirmation(t) },
			do: func(s *Server, ctx context.Context, p *incidentPage, _ url.Values, incident int64) (outcome, error) {
				_, err := s.auth.DisableKey(ctx, admin.ContainKeyRequest{ID: p.key.ID, IncidentID: incident})
				return outcome{toast: "Key disabled. kman refuses it from the next request on."}, err
			},
		},
		"enable": {
			confirm: func(_ *incidentPage, t keyTarget) confirmation { return enableConfirmation(t) },
			do: func(s *Server, ctx context.Context, p *incidentPage, _ url.Values, _ int64) (outcome, error) {
				_, err := s.auth.EnableKey(ctx, admin.KeyRef{ID: p.key.ID})
				return outcome{toast: "Key enabled."}, err
			},
		},
		"rotate": {options: []string{"1h", "24h", "7d"}, secret: true,
			confirm: func(p *incidentPage, t keyTarget) confirmation {
				c := rotateConfirmation(t, p.option)
				if p.oldSecretOnly() {
					c.does = append([]string{"The old secret this incident saw is refused already. This replaces the secret your apps use now."}, c.does...)
				}
				return c
			},
			do: func(s *Server, ctx context.Context, p *incidentPage, _ url.Values, incident int64) (outcome, error) {
				secrets, err := s.rotate(ctx, p.key, p.option, incident, p.programs())
				return outcome{secrets: secrets}, err
			},
		},
		"revoke": {
			confirm: func(_ *incidentPage, t keyTarget) confirmation { return revokeConfirmation(t) },
			do: func(s *Server, ctx context.Context, p *incidentPage, form url.Values, incident int64) (outcome, error) {
				if err := typedName(form, p.keyName()); err != nil {
					return outcome{}, err
				}
				_, err := s.auth.RevokeKey(ctx, admin.ContainKeyRequest{ID: p.key.ID, IncidentID: incident})
				return outcome{toast: "Key revoked."}, err
			},
		},
		"compromise": {secret: true,
			confirm: func(p *incidentPage, t keyTarget) confirmation {
				return compromiseConfirmation(compromiseTarget{credential: *p.credential, keys: p.keys, incident: t.incident, path: t.path, back: t.back})
			},
			do: func(s *Server, ctx context.Context, p *incidentPage, form url.Values, incident int64) (outcome, error) {
				if p.credential == nil {
					return outcome{}, formError("The key has no credential to replace.")
				}
				secrets, err := s.compromise(ctx, *p.credential, form, incident, p.programs())
				return outcome{secrets: secrets, toast: "Credential replaced."}, err
			},
		},
		"resolve": {options: []string{"false-positive"}, confirm: resolveConfirmation,
			do: func(s *Server, ctx context.Context, p *incidentPage, _ url.Values, _ int64) (outcome, error) {
				_, err := s.auth.ResolveIncident(ctx, admin.ResolveIncidentRequest{ID: p.id(), As: p.resolveAs()})
				return outcome{toast: "Incident resolved."}, err
			},
		},
	}
}

// programs are the programs the incident saw.
func (p *incidentPage) programs() []string {
	var out []string
	for _, d := range p.detail.Detections {
		if c := d.Evidence.Client; c != "" && !slices.Contains(out, c) {
			out = append(out, c)
		}
	}
	return out
}

// openConfirmation is the confirmation to show in a step, if the open action is
// one the step offers now.
func (p *incidentPage) openConfirmation(r response) *confirmation {
	if !slices.ContainsFunc(r.offers, func(o offer) bool { return o.action == p.open }) {
		return nil
	}
	path := p.path() + "/" + p.open
	// A rotation names its grace period itself.
	if p.option != "" && p.open != "rotate" {
		path += "/" + p.option
	}
	c := incidentActions[p.open].confirm(p, keyTarget{key: p.key, incident: p.forThis(), path: path, back: p.path()})
	c.asked = true
	return &c
}

func acknowledgeConfirmation(p *incidentPage, t keyTarget) confirmation {
	c := confirmation{id: "acknowledge", title: "Acknowledge incident " + strconv.FormatInt(p.id(), 10) + "?", action: t.path, cancel: t.back,
		does:    []string{"Marks the incident as seen. Repeats of it stop alerting; a higher severity or a new rule still alerts.", "An acknowledged incident never expires."},
		spares:  []string{"The key keeps working: nothing is blocked.", "The incident stays open."},
		undo:    "An incident cannot be un-acknowledged, but nothing about the key changes.",
		command: cmdAckIncident(p.id()), submit: "Acknowledge"}
	if p.canary != nil {
		c.does = []string{"Marks the incident as seen."}
		c.spares = []string{"The canary still refuses every request.", p.canaryAlerts(), "The incident stays open."}
		c.undo = "An incident cannot be un-acknowledged, but nothing about the canary changes."
	}
	return c
}

// canaryAlerts is what acknowledging a canary's incident leaves of its alerts. A
// canary's alert is its own, held to one in ten minutes whatever the incident's
// state (ADR 0013), and a revoked canary raises none.
func (p *incidentPage) canaryAlerts() string {
	if p.canary.State == admin.CanaryRevoked {
		return "The canary is revoked, so it alerts no more."
	}
	return "Its further uses still alert, at most once every 10 minutes."
}

// candidateWords names a place an incident saw.
func candidateWords(c admin.KnownSourceCandidate) string {
	switch {
	case c.Withheld:
		return "A network, which is not shown"
	case c.Kind == "country":
		return "Country " + c.Value
	case c.Kind == "asn":
		return "Network operator AS" + c.Value + " " + c.Label
	case c.Kind == "client":
		return "Program " + c.Value
	case c.Kind == "cidr":
		return "Network " + c.Value
	}
	return sentence(c.Kind) + " " + c.Value
}

func thisWasMeConfirmation(p *incidentPage, t keyTarget) confirmation {
	add, wide := p.option != "only" && len(p.detail.Candidates) > 0, p.option == "every-key"
	c := confirmation{id: "this-was-me", title: "Was this you?", action: t.path, cancel: t.back,
		command: cmdThisWasMe(p.id(), add, add && wide), submit: "Yes, this was me"}
	c.does = []string{"Resolves incident " + strconv.FormatInt(p.id(), 10) + " as a false positive: you say you caused it."}
	var seen []string
	withheld := false
	for _, candidate := range p.detail.Candidates {
		if candidate.Withheld {
			withheld = true
			continue
		}
		seen = append(seen, candidateWords(candidate))
	}
	switch {
	case p.oldSecretOnly():
		c.does = append(c.does, "Adds no known source: another use of an old secret raises an incident again.")
	case !add:
		c.does = append(c.does, "Adds no known source: the same places can raise a detection again.")
		if len(p.detail.Candidates) > 0 {
			c.commandNote = "In a terminal, the command asks whether to add what the incident saw: answer N."
		}
	default:
		scope := "for this key"
		if wide {
			scope = "for every key"
		}
		c.does = append(c.does, "Adds what it saw as known sources "+scope+", so they stop counting as new:")
		c.does = append(c.does, seen...)
	}
	if len(p.detail.Candidates) > 0 {
		c.choices = choices("Known sources", []choice{
			{label: "Add for this key", path: p.path() + "/this-was-me", chosen: add && !wide},
			{label: "Add for every key", path: p.path() + "/this-was-me/every-key", chosen: add && wide},
			{label: "Add none", path: p.path() + "/this-was-me/only", chosen: !add},
		})
	}
	if add {
		c.fields = seenField(candidatesSeen(p.detail.Candidates))
	}
	c.spares = []string{"The key keeps its secret, policy and state.", "A key you disabled stays disabled."}
	if add && withheld {
		c.spares = append(c.spares, "The network is not added: adding it would show a client address while expose_client_addresses is off.")
	}
	c.undo = "A resolved incident cannot be reopened. A known source can be removed under Keys, on the Known sources page."
	return c
}

// candidatesSeen stands for the places a confirmation listed. The command adds
// every place the incident has seen when it runs, and the operator confirmed
// the ones listed: an incident that has seen another since, which a thief using
// the key from a new place makes it do, is not confirmed.
func candidatesSeen(candidates []admin.KnownSourceCandidate) string {
	lines := make([]string, len(candidates))
	for i, c := range candidates {
		lines[i] = c.Kind + "/" + c.Value + "/" + strconv.FormatBool(c.Withheld)
	}
	slices.Sort(lines)
	sum := sha256.Sum256([]byte(strings.Join(lines, "\n")))
	return hex.EncodeToString(sum[:8])
}

func (s *Server) thisWasMe(ctx context.Context, p *incidentPage, form url.Values, _ int64) (outcome, error) {
	add := p.option != "only" && len(p.detail.Candidates) > 0
	if add && form.Get("seen") != candidatesSeen(p.detail.Candidates) {
		return outcome{}, formError("The incident saw something new after you opened this confirmation, so what it would add has changed. Nothing was changed. Open the confirmation again to see what it would add now.")
	}
	got, err := s.auth.ThisWasMe(ctx, admin.ThisWasMeRequest{ID: p.id(), AddKnownSources: add, InstallWide: add && p.option == "every-key"})
	said := "Resolved as a false positive."
	if n := len(got.Added); n > 0 {
		said += " " + counted(n, "known source") + " added."
	}
	if n := got.WithheldNetworks; n == 1 {
		said += " 1 network was not added, because client addresses are not shown."
	} else if n > 1 {
		said += " " + strconv.Itoa(n) + " networks were not added, because client addresses are not shown."
	}
	return outcome{toast: said}, err
}

func (p *incidentPage) resolveAs() string {
	if p.option == "false-positive" {
		return "false-positive"
	}
	return "confirmed"
}

func resolveConfirmation(p *incidentPage, t keyTarget) confirmation {
	as := p.resolveAs()
	c := confirmation{id: "resolve", title: "Resolve incident " + strconv.FormatInt(p.id(), 10) + "?", action: t.path, cancel: t.back,
		command: cmdResolve(p.id(), as), submit: "Resolve as confirmed",
		choices: choices("How it ended", []choice{
			{label: "Confirmed", path: p.path() + "/resolve", chosen: as == "confirmed"},
			{label: "False positive", path: p.path() + "/resolve/false-positive", chosen: as != "confirmed"},
		})}
	if as == "confirmed" {
		c.does = []string{"Ends the incident as confirmed: it was real."}
		// A canary has no baseline to hold anything out of.
		if p.canary == nil {
			c.does = append(c.does, "What it held out of the key’s baseline is dropped.")
		}
	} else {
		c.does = []string{"Ends the incident as a false positive: it was not a problem."}
		c.submit = "Resolve as false positive"
	}
	c.spares = []string{"The key keeps its state: resolving does not block or unblock anything."}
	if p.canary != nil {
		c.spares = []string{"The canary stays fired: resolving does not arm it again. Its page does that."}
	}
	c.undo = "A resolved incident cannot be reopened. A new detection opens a new one."
	return c
}

// incidentChange takes the form of a confirmation.
func (s *Server) incidentChange(w http.ResponseWriter, r *http.Request, _ admin.DashboardSession) {
	id, name, option, ok := parseIncidentPath(r.URL.Path)
	if !ok || name == "" {
		s.respond(w, r, "attention", missingIncident())
		return
	}
	action := incidentActions[name]
	takeChange(s, w, r, change[*incidentPage]{
		section: "attention", secret: action.secret, missing: missingIncident,
		read: func(ctx context.Context) (*incidentPage, error) { return s.readIncident(ctx, id) },
		do: func(ctx context.Context, p *incidentPage, form url.Values) (outcome, error) {
			p.open, p.option = name, option
			incident, err := incidentField(form, id)
			if err != nil {
				return outcome{}, err
			}
			return action.do(s, ctx, p, form, incident)
		},
		show: func(p *incidentPage, refused *failure) view {
			p.refused = refused
			return p.view(incidentPane(p))
		},
	})
}

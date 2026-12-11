package dashboard

// The upstreams and their credentials (SPEC §13): a list that says what each
// one still needs, and a page for each with its credentials, the keys that use
// them and the answer to a leaked one.

import (
	"context"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/kiranscript/kman/internal/admin"
)

const (
	upstreamsPath   = "/ui/upstreams"
	newUpstreamPath = "/ui/upstreams/new"
)

// A connected upstream is one with the keys made on it, revoked ones among them.
type connected struct {
	upstream admin.Upstream
	keys     []admin.Key
	// nextCredential is the name its first credential would take.
	nextCredential string
}

// liveKeys are the upstream's keys that are not revoked.
func (c connected) liveKeys() []admin.Key {
	var keys []admin.Key
	for _, k := range c.keys {
		if k.Status != admin.KeyRevoked {
			keys = append(keys, k)
		}
	}
	return keys
}

// on are the keys made on one credential, by name.
func (c connected) on(credential string) []admin.Key {
	var keys []admin.Key
	for _, k := range c.keys {
		if k.CredentialID == credential {
			keys = append(keys, k)
		}
	}
	return keys
}

func (c connected) path() string { return upstreamPath(c.upstream.Name, c.upstream.ID) }

// setupPath is where adding the upstream goes on from.
func (c connected) setupPath() string { return newUpstreamPath + "/" + c.upstream.ID }

func (c connected) credential(id string) (admin.Credential, bool) {
	i := slices.IndexFunc(c.upstream.Credentials, func(x admin.Credential) bool { return x.ID == id })
	if i < 0 {
		return admin.Credential{}, false
	}
	return c.upstream.Credentials[i], true
}

// credentialChanged is when a credential was last added or replaced, zero for
// an upstream with none.
func (c connected) credentialChanged() time.Time {
	var latest time.Time
	for _, credential := range c.upstream.Credentials {
		at := credential.CreatedAt
		if credential.RotatedAt != nil {
			at = *credential.RotatedAt
		}
		if at.After(latest) {
			latest = at
		}
	}
	return latest
}

// providers are every upstream, by name, with its keys.
type providers struct{ all []connected }

func (s *Server) readProviders(ctx context.Context) (providers, error) {
	var p providers
	upstreams, err := s.auth.ListUpstreams(ctx)
	if err != nil {
		return p, err
	}
	keys, err := s.auth.ListKeys(ctx, admin.KeyQuery{})
	if err != nil {
		return p, err
	}
	for _, u := range upstreams.Upstreams {
		c := connected{upstream: u}
		for _, k := range keys.Keys {
			if k.UpstreamID == u.ID {
				c.keys = append(c.keys, k)
			}
		}
		slices.SortStableFunc(c.keys, func(a, b admin.Key) int {
			return strings.Compare(admin.KeyLabel(a.Name, "", a.ID), admin.KeyLabel(b.Name, "", b.ID))
		})
		p.all = append(p.all, c)
	}
	return p, nil
}

// address is where an upstream forwards to, as a row says it.
func address(u admin.Upstream) string {
	usual := 80
	if u.TLS {
		usual = 443
	}
	if u.Port == usual {
		return u.Host
	}
	return u.Host + ":" + strconv.Itoa(u.Port)
}

func (p providers) rows() []listRow {
	rows := make([]listRow, 0, len(p.all))
	for _, c := range p.all {
		row := listRow{ID: c.upstream.ID, Href: c.path(), Title: c.upstream.Name, Sub: address(c.upstream)}
		switch creds := c.upstream.Credentials; {
		case len(creds) == 1 && creds[0].Last4 != "":
			row.Sub += " · " + credentialHint(creds[0])
		case len(creds) > 1:
			row.Sub += " · " + counted(len(creds), "credential")
		}
		if changed := c.credentialChanged(); !changed.IsZero() {
			row.Meta = relTime(changed)
		}
		switch {
		case len(c.upstream.Credentials) == 0:
			row.Badge = badge("upstream", look{"warn", iconHigh, "No credential"})
		case len(c.liveKeys()) == 0:
			row.Badge = badge("upstream", look{"info", iconKey, "No key yet"})
		default:
			row.Badge = badge("upstream", look{"neutral", iconKey, counted(len(c.liveKeys()), "key")})
		}
		rows = append(rows, row)
	}
	return rows
}

func (p providers) list() listView {
	return listView{id: "upstreams", title: "Upstreams", actions: connectAnother(), rows: p.rows(), empty: &empty{
		icon: iconUpstream, title: "No upstreams yet", text: "An upstream is a provider kman forwards to.", command: cmdAddUpstream(),
	}}
}

// --- An upstream's page -------------------------------------------------------

type upstreamPage struct {
	connected
	// preset is the title of the preset the upstream was copied from, "" for a
	// custom one.
	preset string
	// open is the credential whose compromise is being confirmed, and
	// secretProblem what is wrong with the new key typed into it.
	open, secretProblem string
	// refused says why the change just asked for was not made.
	refused *failure
}

func (s *Server) readUpstreamPage(ctx context.Context, ref string) (*upstreamPage, error) {
	u, err := s.auth.GetUpstream(ctx, admin.UpstreamRef{Ref: ref})
	if err != nil {
		return nil, err
	}
	p := &upstreamPage{connected: connected{upstream: u}}
	all, err := s.readProviders(ctx)
	if err != nil {
		return nil, err
	}
	var credentials []string
	for _, c := range all.all {
		if c.upstream.ID == u.ID {
			p.keys = c.keys
		}
		for _, credential := range c.upstream.Credentials {
			credentials = append(credentials, credential.Name)
		}
	}
	p.nextCredential = credentialName(u.Name, credentials)
	if u.Preset != "" {
		p.preset = u.Preset
		presets, err := s.auth.ListPresets(ctx)
		if err != nil {
			return nil, err
		}
		for _, preset := range presets.Presets {
			if preset.Name == u.Preset {
				p.preset = preset.Title
			}
		}
	}
	return p, nil
}

func (p *upstreamPage) view() view {
	return view{title: "Upstream " + visible(p.upstream.Name), pane: upstreamPane(p), path: p.path()}
}

func (p *upstreamPage) regions() []region {
	return []region{{"upstream-head", upstreamHead(p)}, {"upstream-credentials", upstreamCredentials(p)}, {"upstream-settings", upstreamSettings(p)}}
}

func (p *upstreamPage) confirmation() *confirmation {
	credential, ok := p.credential(p.open)
	if !ok {
		return nil
	}
	c := compromiseConfirmation(compromiseTarget{credential: credential, keys: p.keys, secretProblem: p.secretProblem,
		path: p.path() + "/compromise/" + credential.ID, back: p.path()})
	return &c
}

// keySentAs is how the upstream is given its credential.
func keySentAs(a admin.Auth) string {
	switch {
	case a.Header != "":
		return a.Header
	case a.BasicUsername != "":
		return "Basic auth, with the username " + a.BasicUsername
	}
	return "Basic auth, with the credential as user:password"
}

func credentialHint(c admin.Credential) string {
	if c.Last4 == "" {
		return "Too short to show any of it"
	}
	return "ends in " + c.Last4
}

func missingUpstream() view {
	return view{title: "No such upstream", status: http.StatusNotFound, pane: errorState(failure{
		title:    "No such upstream",
		happened: "There is no upstream at this address.",
		next:     "It may have been renamed or removed. Check the list.",
		command:  cmdListUpstreams(),
		home:     true,
	})}
}

// parseUpstreamPath reads /ui/upstreams/<ref>[/compromise/<credential id>].
func parseUpstreamPath(path string) (ref, credential string, ok bool) {
	rest, ok := strings.CutPrefix(path, upstreamsPath+"/")
	parts := strings.Split(rest, "/")
	switch {
	case !ok || parts[0] == "" || parts[0] == "new":
		return "", "", false
	case len(parts) == 1:
		return parts[0], "", true
	case len(parts) == 3 && parts[1] == "compromise" && parts[2] != "":
		return parts[0], parts[2], true
	}
	return "", "", false
}

func (s *Server) upstreamView(r *http.Request) (view, error) {
	ref, credential, ok := parseUpstreamPath(r.URL.Path)
	if !ok {
		return missingUpstream(), nil
	}
	p, err := s.readUpstreamPage(r.Context(), ref)
	if isNotFound(err) {
		return missingUpstream(), nil
	} else if err != nil {
		return view{}, err
	}
	if _, ok := p.credential(credential); credential != "" && !ok {
		return missingCredential(), nil
	}
	p.open = credential
	return p.view(), nil
}

func missingCredential() view {
	return view{title: "No such credential", status: http.StatusNotFound, pane: errorState(failure{
		title:    "No such credential",
		happened: "This upstream holds no credential at this address.",
		next:     "It may have been removed. Check the list.",
		command:  cmdListUpstreams(),
		home:     true,
	})}
}

// upstreamChange takes the one change of an upstream's page: the compromise of
// one of its credentials.
func (s *Server) upstreamChange(w http.ResponseWriter, r *http.Request, _ admin.DashboardSession) {
	ref, credential, ok := parseUpstreamPath(r.URL.Path)
	if !ok || credential == "" {
		s.respond(w, r, "upstreams", missingCredential())
		return
	}
	var problem string
	takeChange(s, w, r, change[*upstreamPage]{
		section: "upstreams", secret: true, missing: missingCredential,
		read: func(ctx context.Context) (*upstreamPage, error) {
			p, err := s.readUpstreamPage(ctx, ref)
			if err != nil {
				return nil, err
			}
			if _, ok := p.credential(credential); !ok {
				return nil, &admin.Error{Code: admin.CodeNotFound, Message: "no such credential on this upstream"}
			}
			return p, nil
		},
		do: func(ctx context.Context, p *upstreamPage, form url.Values) (outcome, error) {
			c, _ := p.credential(credential)
			if err := typedName(form, c.Name); err != nil {
				return outcome{}, err
			}
			if problem = secretProblem(strings.TrimSpace(form.Get("secret")), p.upstream.Auth); problem != "" {
				return outcome{}, formError("Nothing was changed. Correct what is marked below.")
			}
			secrets, err := s.compromise(ctx, c, form, 0, nil)
			if err != nil {
				return outcome{}, err
			}
			return outcome{secrets: secrets, toast: "Credential replaced."}, nil
		},
		show: func(p *upstreamPage, refused *failure) view {
			if refused != nil {
				p.open, p.refused, p.secretProblem = credential, refused, problem
			}
			return p.view()
		},
	})
}

// upstreamUpdates are the parts of an upstream's page, kept current. A
// confirmation is not among them.
func (s *Server) upstreamUpdates(ctx context.Context, path string) ([]update, error) {
	ref, _, ok := parseUpstreamPath(path)
	if !ok {
		return nil, nil
	}
	p, err := s.readUpstreamPage(ctx, ref)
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

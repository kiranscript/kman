package dashboard

// Connecting a provider: one page with three sections, each saved on its own,
// so a half-done one is picked up where it was left. The upstream, then the
// provider's key, then the first virtual key. Its address says how far it is:
//
//	/ui/upstreams/new                the upstream
//	/ui/upstreams/new/<id>           what the upstream still needs
//	/ui/upstreams/new/<id>/<key id>  waiting for that key's first request

import (
	"context"
	"net"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"unicode"

	"github.com/a-h/templ"

	"github.com/kiranscript/kman/internal/admin"
)

// customProvider is the choice of a provider no preset describes.
const customProvider = "custom"

// An upstreamForm is the first section as typed.
type upstreamForm struct{ preset, name, baseURL, paths string }

// A providerAddress is what a base URL says.
type providerAddress struct {
	host string
	port int
	tls  bool
	// path is without a trailing slash, "" for none.
	path string
}

func usualPort(tls bool) int {
	if tls {
		return 443
	}
	return 80
}

// parseBaseURL reads a provider's base URL, or says how to correct it.
func parseBaseURL(typed string) (providerAddress, string) {
	var a providerAddress
	const scheme = "Start it with https://, or with http:// for a server on this machine or your own network."
	switch {
	case typed == "":
		return a, "Type the provider’s base URL, such as https://api.example.com/v1."
	case !strings.Contains(typed, "://"):
		return a, scheme
	}
	u, err := url.Parse(typed)
	switch {
	case err != nil:
		return a, "That is not a URL. Type one such as https://api.example.com/v1."
	case (u.Scheme != "http" && u.Scheme != "https") || u.Opaque != "":
		return a, scheme
	case u.User != nil:
		return a, "Leave out the user name and password: the provider’s key goes in step 2. They have been removed here."
	case u.RawQuery != "" || u.ForceQuery || u.Fragment != "":
		return a, "Leave out what follows ? or #. It has been removed here."
	case u.Hostname() == "":
		return a, "Name the provider’s host, such as https://api.example.com."
	}
	a.tls = u.Scheme == "https"
	a.host, a.port, a.path = u.Hostname(), usualPort(a.tls), strings.TrimRight(u.Path, "/")
	if p := u.Port(); p != "" {
		n, err := strconv.Atoi(p)
		if err != nil || n < 1 || n > 65535 {
			return a, "The port is a number from 1 to 65535."
		}
		a.port = n
	}
	return a, ""
}

// withoutSecrets is a base URL as a form may show it again: without a user name,
// a password, a query or a fragment, any of which may hold one.
func withoutSecrets(typed string) string {
	u, err := url.Parse(typed)
	// What does not read as scheme://host cannot be taken apart.
	if err != nil || u.Opaque != "" || !strings.Contains(typed, "://") {
		if strings.ContainsAny(typed, "@?#") {
			return ""
		}
		return typed
	}
	if u.User == nil && u.RawQuery == "" && !u.ForceQuery && u.Fragment == "" {
		return typed
	}
	u.User, u.RawQuery, u.ForceQuery, u.Fragment, u.RawFragment = nil, "", false, "", ""
	return u.String()
}

// pathRules are the rules of the paths field, one a line.
func pathRules(typed string) []string {
	var rules []string
	for _, line := range strings.Split(typed, "\n") {
		if line = strings.TrimSpace(line); line != "" {
			rules = append(rules, line)
		}
	}
	return rules
}

// reaches says whether a rule could match a request under the base path.
func reaches(rule, base string) bool {
	_, path, ok := strings.Cut(rule, " ")
	if !ok {
		return false
	}
	have := strings.Split(strings.TrimPrefix(path, "/"), "/")
	for i, segment := range strings.Split(strings.TrimPrefix(base, "/"), "/") {
		switch {
		case i >= len(have):
			return false
		case have[i] == "**" && i == len(have)-1:
			return true
		case have[i] != segment && have[i] != "*":
			return false
		}
	}
	return true
}

// An upstreamDraft is what the first section would add.
type upstreamDraft struct {
	request admin.AddUpstreamRequest
	// title is the preset's, "" for a custom provider.
	title string
	// rules are what it would allow.
	rules   []string
	address providerAddress
	baseURL string
}

// draftUpstream reads the first section's form, saying what is wrong field by
// field. It sends only what differs from the preset, as the command does.
func draftUpstream(f upstreamForm, presets []admin.Preset) (upstreamDraft, map[string]string) {
	var d upstreamDraft
	problems := map[string]string{}
	var preset admin.Preset
	if f.preset != customProvider {
		i := slices.IndexFunc(presets, func(p admin.Preset) bool { return p.Name == f.preset })
		if i < 0 {
			problems["preset"] = "Choose your provider, or Custom provider."
			return d, problems
		}
		preset = presets[i]
		d.title, d.rules, d.request.Preset = preset.Title, preset.Paths, preset.Name
	}
	d.request.Name = f.name
	if f.name == "" {
		d.request.Name = preset.Name
	}
	if d.request.Name == "" {
		problems["name"] = "Give it a name, such as my-provider."
	}
	d.baseURL = f.baseURL
	if d.baseURL == "" {
		d.baseURL = preset.BaseURL
	}
	address, problem := parseBaseURL(d.baseURL)
	d.address = address
	set := &d.request.UpstreamSettings
	if problem != "" {
		problems["base_url"] = problem
	} else if d.title == "" {
		set.Host = &address.host
		if address.port != usualPort(address.tls) {
			set.Port = &address.port
		}
		if !address.tls {
			set.TLS = &address.tls
		}
		if address.path != "" {
			set.SDKBasePath = &address.path
		}
	} else {
		if address.path != preset.SDKBasePath {
			expects := "no path"
			end := "Leave the path out"
			if preset.SDKBasePath != "" {
				expects, end = "the path "+preset.SDKBasePath, "End the base URL with it"
			}
			problems["base_url"] = "The " + preset.Title + " preset expects " + expects + ". " + end + ", or choose Custom provider to allow other paths."
		}
		if address.host != preset.Host {
			set.Host = &address.host
		}
		if address.port != preset.Port {
			set.Port = &address.port
		}
		if address.tls != preset.TLS {
			set.TLS = &address.tls
		}
	}
	if d.title == "" {
		d.rules = pathRules(f.paths)
		if len(d.rules) == 0 {
			problems["paths"] = "List at least one request to allow, such as POST /v1/chat/completions."
		}
		set.Paths = &d.rules
	}
	for _, p := range admin.CheckUpstreamRequest(d.request) {
		field := map[string]string{"name": "name", "host": "base_url", "port": "base_url", "sdk_base_path": "base_url", "path_allowlist": "paths"}[p.Field]
		if problems[field] == "" {
			problems[field] = sentence(p.Message) + "."
		}
	}
	if d.title == "" && problems["paths"] == "" && problem == "" && address.path != "" &&
		!slices.ContainsFunc(d.rules, func(rule string) bool { return reaches(rule, address.path) }) {
		problems["paths"] = "None of these is under " + address.path + ", so every request to the base URL would be refused. Write each path in full, such as POST " + address.path + "/chat/completions."
	}
	return d, problems
}

// A setupPage is the page of connecting a provider, as far as it has got.
type setupPage struct {
	// upstream is nil until the first section is saved.
	upstream *connected
	// title is the preset's the upstream was copied from, or its name.
	title string

	presets  []admin.Preset
	form     upstreamForm
	problems map[string]string
	// review is the first section's confirmation, in place of its form.
	review *confirmation

	// credentialProblem is what is wrong with the provider's key just typed.
	credentialProblem string

	// keyBody is the third section's form or confirmation, when it is the one to
	// be saved.
	keyBody templ.Component

	// key is the one whose first request is waited for, and first what is known
	// of it.
	key   *admin.Key
	first firstRequest
	// keyInPath says the page's address names the key.
	keyInPath bool

	refused *failure
}

func (p *setupPage) path() string {
	switch {
	case p.upstream == nil:
		return newUpstreamPath
	case p.key != nil && p.keyInPath:
		return p.upstream.setupPath() + "/" + p.key.ID
	}
	return p.upstream.setupPath()
}

func (p *setupPage) view() view {
	return view{title: "Connect a provider", pane: setupPane(p), path: p.path()}
}

// steps are the three sections, done, to be saved now, or waiting for one before.
func (p *setupPage) steps() []step {
	upstream := step{title: "The upstream", state: stepCurrent}
	credential := step{title: "The provider’s key", state: stepLater, why: "Save step 1 first."}
	key := step{title: "A key for your app", state: stepLater, why: "Save steps 1 and 2 first."}
	switch {
	case p.upstream == nil:
		if p.review != nil {
			upstream.body = inlineConfirm(*p.review)
		} else {
			upstream.body = upstreamFields(p)
		}
		return []step{upstream, credential, key}
	}
	upstream.state, upstream.body = stepDone, upstreamSaved(p)
	if len(p.upstream.upstream.Credentials) == 0 {
		credential.state, credential.why, credential.body = stepCurrent, "", inlineConfirm(p.credentialConfirmation())
		key.why = "Save step 2 first."
		return []step{upstream, credential, key}
	}
	credential.state, credential.why, credential.body = stepDone, "", credentialSaved(p.upstream)
	if p.keyBody != nil {
		key.state, key.why, key.body = stepCurrent, "", p.keyBody
	} else {
		key.state, key.why, key.body = stepDone, "", keysSaved(p.upstream)
	}
	return []step{upstream, credential, key}
}

// --- The pages ----------------------------------------------------------------

func (s *Server) newSetup(ctx context.Context) (*setupPage, error) {
	presets, err := s.auth.ListPresets(ctx)
	if err != nil {
		return nil, err
	}
	return &setupPage{presets: presets.Presets, problems: map[string]string{}}, nil
}

// readSetup reads how far connecting the upstream with this id has got, and
// waits for keyID's first request, or that of its newest key when keyID is "".
func (s *Server) readSetup(ctx context.Context, upstreamID, keyID string) (*setupPage, error) {
	page, err := s.readUpstreamPage(ctx, upstreamID)
	if err != nil {
		return nil, err
	}
	p := &setupPage{upstream: &page.connected, title: page.preset, problems: map[string]string{}}
	if p.title == "" {
		p.title = page.upstream.Name
	}
	for _, k := range page.keys {
		switch {
		case keyID != "" && k.ID == keyID:
			p.key, p.keyInPath = &k, true
		case keyID == "" && k.Status != admin.KeyRevoked && (p.key == nil || k.CreatedAt.After(p.key.CreatedAt)):
			p.key = &k
		}
	}
	switch {
	case keyID != "" && p.key == nil:
		return nil, errNoSetup
	case p.key != nil:
		if p.first, err = s.readFirstRequest(ctx, p.key.ID); err != nil {
			return nil, err
		}
	case len(page.upstream.Credentials) > 0:
		if p.keyBody, err = s.newKeyBody(ctx, s.firstKeyFlow(page.upstream.ID)); err != nil {
			return nil, err
		}
	}
	return p, nil
}

var errNoSetup = &admin.Error{Code: admin.CodeNotFound, Message: "no such key on this upstream"}

// parseSetupPath reads /ui/upstreams/new/<id>[/<last>].
func parseSetupPath(path string) (id, last string, ok bool) {
	rest, ok := strings.CutPrefix(path, newUpstreamPath+"/")
	id, last, more := strings.Cut(rest, "/")
	if !ok || id == "" || (more && last == "") || strings.Contains(last, "/") {
		return "", "", false
	}
	return id, last, true
}

func (s *Server) newUpstreamView(r *http.Request) (view, error) {
	p, err := s.newSetup(r.Context())
	if err != nil {
		return view{}, err
	}
	return p.view(), nil
}

func (s *Server) setupView(r *http.Request) (view, error) {
	id, key, ok := parseSetupPath(r.URL.Path)
	if !ok {
		return missingUpstream(), nil
	}
	p, err := s.readSetup(r.Context(), id, key)
	if isNotFound(err) {
		return missingUpstream(), nil
	} else if err != nil {
		return view{}, err
	}
	return p.view(), nil
}

// --- The first section --------------------------------------------------------

func addUpstreamConfirmation(f upstreamForm, d upstreamDraft) confirmation {
	name, base := d.request.Name, d.baseURL
	provider := "the provider"
	if d.title != "" {
		provider = d.title
	}
	c := confirmation{id: "add-upstream", title: "Add the upstream " + name + "?", submit: "Add upstream", action: newUpstreamPath, cancel: upstreamsPath,
		does:     []string{"Connects " + provider + " at " + base + " as the upstream " + name + "."},
		spares:   []string{"Nothing is sent to the provider.", "Your other upstreams and keys are not touched."},
		undoable: true, undo: "Remove it from a terminal with kman upstream rm, while no key depends on it.",
		command: cmdAddUpstreamWith(d.request), fields: upstreamHidden(f), also: changeButton(), asked: true}
	switch {
	case slices.Contains(d.rules, "* /**"):
		c.does = append(c.does, "The rule * /** allows every request there is: a leaked key could ask the provider for anything it offers.")
	case d.title != "":
		c.does = append(c.does, "Allows the "+counted(len(d.rules), "request")+" the "+d.title+" preset lists, and refuses every other request.")
	default:
		c.does = append(c.does, "Allows only "+strings.Join(d.rules, ", ")+", and refuses every other request.")
	}
	if !d.address.tls {
		warning := "Sends the provider’s key to it without encryption."
		if !onThisMachine(d.address.host) {
			warning += " Use http only for a server on this machine or on a network you trust."
		}
		c.does = append(c.does, warning)
	}
	return c
}

func onThisMachine(host string) bool {
	ip := net.ParseIP(host)
	return host == "localhost" || (ip != nil && ip.IsLoopback())
}

func (s *Server) addUpstreamChange(w http.ResponseWriter, r *http.Request, _ admin.DashboardSession) {
	form, ok := changeForm(w, r)
	if !ok {
		return
	}
	// typed reads the section as the form has it, and checks it.
	typed := func(ctx context.Context) (*setupPage, upstreamDraft, error) {
		p, err := s.newSetup(ctx)
		if err != nil {
			return nil, upstreamDraft{}, err
		}
		trim := func(name string) string { return strings.TrimSpace(form.Get(name)) }
		p.form = upstreamForm{preset: form.Get("preset"), name: trim("name"), baseURL: trim("base_url"), paths: form.Get("paths")}
		d, problems := draftUpstream(p.form, p.presets)
		p.problems = problems
		p.form.baseURL = withoutSecrets(p.form.baseURL)
		return p, d, nil
	}
	show := func(p *setupPage, status int) {
		v := p.view()
		v.status = status
		s.respond(w, r, "upstreams", v)
	}
	if form.Get("change") != "" || form.Get("step") != "create" {
		p, d, err := typed(r.Context())
		if err == nil && form.Get("change") == "" && p.problems["name"] == "" && d.request.Name != "" {
			var taken admin.UpstreamList
			taken, err = s.auth.ListUpstreams(r.Context())
			if slices.ContainsFunc(taken.Upstreams, func(u admin.Upstream) bool { return u.Name == d.request.Name }) {
				p.problems["name"] = "An upstream already has this name. Choose another."
			}
		}
		switch {
		case err != nil:
			s.respond(w, r, "upstreams", s.errorView(r, err))
		case form.Get("change") != "":
			p.problems = map[string]string{}
			show(p, http.StatusOK)
		case len(p.problems) > 0:
			show(p, http.StatusBadRequest)
		default:
			c := addUpstreamConfirmation(p.form, d)
			p.review = &c
			show(p, http.StatusOK)
		}
		return
	}
	var added *admin.Upstream
	var draft upstreamDraft
	takeChange(s, w, r, change[*setupPage]{
		section: "upstreams", missing: missingUpstream,
		read: func(ctx context.Context) (p *setupPage, err error) {
			p, draft, err = typed(ctx)
			return p, err
		},
		do: func(ctx context.Context, p *setupPage, _ url.Values) (outcome, error) {
			if len(p.problems) > 0 {
				return outcome{}, formError("The form is not as it was reviewed. Nothing was added: review it again.")
			}
			u, err := s.auth.AddUpstream(ctx, draft.request)
			if err != nil {
				return outcome{}, err
			}
			added = &u
			return outcome{toast: "Upstream added."}, nil
		},
		show: func(p *setupPage, refused *failure) view {
			if added != nil {
				next, err := s.readSetup(r.Context(), added.ID, "")
				if err != nil {
					return s.errorView(r, err)
				}
				return next.view()
			}
			p.refused, p.problems = refused, map[string]string{}
			return p.view()
		},
	})
}

// --- The second section -------------------------------------------------------

// credentialName is the name the upstream's first credential takes: the
// upstream's, or the next one free.
func credentialName(upstream string, taken []string) string {
	base := upstream
	if len(base) > 60 {
		base = base[:60]
	}
	name := base
	for n := 2; slices.Contains(taken, name); n++ {
		name = base + "-" + strconv.Itoa(n)
	}
	return name
}

// takesUserAndPassword says the upstream's secret is both halves of basic auth.
func takesUserAndPassword(a admin.Auth) bool { return a.Header == "" && a.BasicUsername == "" }

func (p *setupPage) credentialConfirmation() confirmation {
	u := p.upstream.upstream
	name := p.upstream.nextCredential
	from := "for " + u.Name
	if u.Preset != "" {
		from = "from " + p.title
	}
	return confirmation{id: "add-credential", title: "Add the key " + from, submit: "Save credential",
		action: p.upstream.setupPath() + "/credential", cancel: p.upstream.path(),
		does: []string{"Seals the key you give here as the credential " + name + ". kman presents it to " + u.Host + " with each request it forwards.",
			"kman never shows it again, on this page or in a terminal."},
		spares:   []string{"Nothing is sent to the provider yet.", "No app and no virtual key changes."},
		undoable: true, undo: "Replace it from a terminal with kman credential update, or remove it with kman credential rm while no key uses it.",
		command: cmdAddCredential(name, u.Name), commandNote: "The command asks for the key: a secret is never part of a command.",
		fields: credentialFields(name, takesUserAndPassword(u.Auth), p.credentialProblem), needScript: true, asked: true}
}

// secretProblem is what is wrong with a provider's key as typed. It never quotes
// it.
func secretProblem(secret string, auth admin.Auth) string {
	switch {
	case secret == "":
		return "Paste the key from the provider."
	case len(secret) > 16<<10:
		return "That is longer than any key: over 16 KiB. Paste the key alone."
	case strings.ContainsFunc(secret, unicode.IsControl):
		return "It holds a line break or another character no key has. Copy the key alone, and paste it again."
	}
	if user, _, ok := strings.Cut(secret, ":"); takesUserAndPassword(auth) && (!ok || user == "") {
		return "This provider takes a user name and password: type them as user:password."
	}
	return ""
}

func (s *Server) addCredential(w http.ResponseWriter, r *http.Request, id string) {
	form, ok := changeForm(w, r)
	if !ok || !onlyFromThePage(w, r) {
		return
	}
	p, err := s.readSetup(r.Context(), id, "")
	switch {
	case isNotFound(err):
		s.respond(w, r, "upstreams", missingUpstream())
		return
	case err != nil:
		s.respond(w, r, "upstreams", s.errorView(r, err))
		return
	}
	secret := strings.TrimSpace(form.Get("secret"))
	if p.credentialProblem = secretProblem(secret, p.upstream.upstream.Auth); p.credentialProblem != "" {
		v := p.view()
		v.status = http.StatusBadRequest
		s.respond(w, r, "upstreams", v)
		return
	}
	name := form.Get("name")
	_, err = s.auth.AddCredential(r.Context(), admin.AddCredentialRequest{Name: name, Upstream: p.upstream.upstream.ID, Secret: admin.Secret(secret)})
	after, readErr := s.readSetup(r.Context(), id, "")
	if readErr != nil {
		s.respond(w, r, "upstreams", s.errorView(r, readErr))
		return
	}
	var v view
	if err != nil {
		refused, status := s.notDone(s.match(r.Method, r.URL.Path).path, err)
		after.refused = &refused
		v = after.view()
		v.status = status
	} else {
		v = after.view()
		v.pane = templ.Join(v.pane, done("Credential saved. kman will not show it again."))
	}
	s.respond(w, r, "upstreams", v)
}

// --- The third section --------------------------------------------------------

// firstKeyFlow creates the upstream's first key, in the page that connects it.
func (s *Server) firstKeyFlow(upstreamID string) keyFlow {
	path := newUpstreamPath + "/" + upstreamID
	return keyFlow{section: "upstreams", path: path, at: path, back: upstreamsPath + "/" + upstreamID, upstream: upstreamID,
		page: func(ctx context.Context, body templ.Component) (view, error) {
			p, err := s.readSetup(ctx, upstreamID, "")
			if err != nil {
				return view{}, err
			}
			p.keyBody, p.key = body, nil
			return p.view(), nil
		},
		made: func(ctx context.Context, k admin.CreatedKey) (view, error) {
			p, err := s.readSetup(ctx, upstreamID, k.Key.ID)
			if err != nil {
				return view{}, err
			}
			return p.view(), nil
		},
	}
}

// setupChange takes the changes of a half-done connection: its credential, and
// its first key.
func (s *Server) setupChange(w http.ResponseWriter, r *http.Request, _ admin.DashboardSession) {
	id, last, ok := parseSetupPath(r.URL.Path)
	if !ok || (last != "" && last != "credential") {
		s.respond(w, r, "upstreams", missingUpstream())
		return
	}
	if last == "credential" {
		s.addCredential(w, r, id)
		return
	}
	u, err := s.auth.GetUpstream(r.Context(), admin.UpstreamRef{Ref: id})
	switch {
	case isNotFound(err) || (err == nil && u.ID != id):
		s.respond(w, r, "upstreams", missingUpstream())
	case err != nil:
		s.respond(w, r, "upstreams", s.errorView(r, err))
	default:
		s.takeNewKey(w, r, s.firstKeyFlow(id))
	}
}

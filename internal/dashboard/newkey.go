package dashboard

// Creating a virtual key: a form, a review that says what will be done and
// shows the command, and the new secret, shown once with the lines to paste
// into an app. It is a component of its own, a keyFlow, for any page that makes
// a key: /ui/keys/new here, and an upstream's first key.

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"unicode"

	"github.com/a-h/templ"

	"github.com/kiranscript/kman/internal/admin"
)

const newKeyPath = "/ui/keys/new"

// defaultDailyCap is the daily spend cap, in dollars, the form starts with, so
// that a key made here bounds what a leak can cost. The operator can clear it.
// kman key create sets none: a default there would change scripts.
const defaultDailyCap = "5"

// cappedNote is what a spend cap refuses besides spend past it.
const cappedNote = "A key with a cap may send only requests kman can price: any other, such as GET /v1/models, is refused with 403 unmetered_request, " +
	"and a model kman has no price for with 403 unknown_model_price."

// unpricedUpstream is why a key gets no cap on an upstream kman cannot price.
const unpricedUpstream = "kman cannot price requests to this upstream, and a capped key there would have every request refused."

// newKeyAdmin names the commands creating a key uses.
type newKeyAdmin interface {
	CreateKey(context.Context, admin.CreateKeyRequest) (admin.CreatedKey, error)
	ListKeys(context.Context, admin.KeyQuery) (admin.KeyList, error)
	ListUpstreams(context.Context) (admin.UpstreamList, error)
}

// A keyFlow is the creation of a key as one page offers it.
type keyFlow struct {
	section string
	// path takes the form by POST. at is the address of the page that offers it,
	// which a reload loads again, and back is where leaving it goes.
	path, at, back string
	// upstream, when set, is the id of the only upstream the key can be made on.
	upstream string
	// page draws the page around the flow's current part.
	page func(ctx context.Context, body templ.Component) (view, error)
	// made is the page behind the new key's secret.
	made func(ctx context.Context, key admin.CreatedKey) (view, error)
}

// A newKey is a key to be made, as the form of its creation says.
type newKey struct {
	name string
	// choice is the id of the credential chosen, which chooses the upstream too.
	choice string
	ttl    string
	note   string
	// typedTags are the tags as typed.
	typedTags string
	tags      []string
	// upstream and credential name the choice, as the command does: credential is
	// "" when the upstream has no other.
	upstream, credential string
	// typedCap is the daily cap as typed, and capMicro the cap the key is made
	// with, 0 for none.
	typedCap string
	capMicro int64
}

// A keyChoice is an upstream, or one credential of an upstream that has several.
type keyChoice struct {
	credential admin.Credential
	upstream   admin.Upstream
}

func (c keyChoice) label() string {
	if len(c.upstream.Credentials) > 1 {
		return c.upstream.Name + " · " + c.credential.Name
	}
	return c.upstream.Name
}

// A lifetime is how long a new key stays valid, as the form offers it.
type lifetime struct {
	flag, label, words string
	seconds            int64
}

const day = 24 * 3600

// lifetimes are those the form offers; the first leaves it to the install.
var lifetimes = []lifetime{
	{"", "The install’s default", "after the install’s default lifetime (90 days unless it was changed)", 0},
	{"24h", "1 day", "after 1 day", day},
	{"7d", "7 days", "after 7 days", 7 * day},
	{"30d", "30 days", "after 30 days", 30 * day},
	{"90d", "90 days", "after 90 days", 90 * day},
	{"365d", "1 year", "after 1 year", 365 * day},
}

// A keyForm is the form of a new key as it stands.
type keyForm struct {
	flow    keyFlow
	choices []keyChoice
	typed   newKey
	// problems are what is wrong, by field.
	problems map[string]string
	// refused says why creating was not done.
	refused *failure
}

func (s *Server) readKeyForm(ctx context.Context, flow keyFlow, form url.Values) (*keyForm, error) {
	upstreams, err := s.auth.ListUpstreams(ctx)
	if err != nil {
		return nil, err
	}
	f := &keyForm{flow: flow, problems: map[string]string{}}
	for _, u := range upstreams.Upstreams {
		if flow.upstream != "" && u.ID != flow.upstream {
			continue
		}
		for _, c := range u.Credentials {
			f.choices = append(f.choices, keyChoice{credential: c, upstream: u})
		}
	}
	trim := func(name string) string { return strings.TrimSpace(form.Get(name)) }
	f.typed = newKey{name: trim("name"), choice: form.Get("credential"), ttl: form.Get("ttl"), note: trim("note"), typedTags: trim("tags"), typedCap: trim("daily_cap")}
	f.typed.tags = strings.FieldsFunc(f.typed.typedTags, func(r rune) bool { return r == ',' || unicode.IsSpace(r) })
	if len(f.choices) == 1 && f.typed.choice == "" && form == nil {
		f.typed.choice = f.choices[0].credential.ID
	}
	if c, ok := f.chosen(); ok {
		f.typed.upstream = c.upstream.Name
		if len(c.upstream.Credentials) > 1 {
			f.typed.credential = c.credential.Name
		}
	}
	// Only the form as it opens is filled in: a cap cleared stays cleared.
	if c, ok := f.chosen(); form == nil && f.offersCap() && (!ok || c.upstream.Metered()) {
		f.typed.typedCap = defaultDailyCap
	}
	if c, ok := f.chosen(); ok && c.upstream.Metered() && f.typed.typedCap != "" {
		f.typed.capMicro, _ = readDollars(f.typed.typedCap) // capProblem says what is wrong with it
	}
	return f, nil
}

// offersCap says whether a key can be capped on any upstream the form offers.
func (f *keyForm) offersCap() bool {
	return slices.ContainsFunc(f.choices, func(c keyChoice) bool { return c.upstream.Metered() })
}

// capProblem is what is wrong with the daily cap as typed, for the upstream
// chosen. The cap the form starts with is not one the operator chose: where it
// cannot be set it is left out, and the review says so.
func (f *keyForm) capProblem() string {
	c, ok := f.chosen()
	switch {
	case f.typed.typedCap == "" || !ok:
		return ""
	case !c.upstream.Metered():
		if f.typed.typedCap == defaultDailyCap {
			return ""
		}
		return "Leave this empty: " + unpricedUpstream
	}
	if _, err := readDollars(f.typed.typedCap); err != nil {
		return err.Error()
	}
	return ""
}

func (f *keyForm) chosen() (keyChoice, bool) {
	i := slices.IndexFunc(f.choices, func(c keyChoice) bool { return c.credential.ID == f.typed.choice })
	if i < 0 {
		return keyChoice{}, false
	}
	return f.choices[i], true
}

func (f *keyForm) lifetime() (lifetime, bool) {
	i := slices.IndexFunc(lifetimes, func(l lifetime) bool { return l.flag == f.typed.ttl })
	if i < 0 {
		return lifetimes[0], false
	}
	return lifetimes[i], true
}

func (f *keyForm) request() admin.CreateKeyRequest {
	req := admin.CreateKeyRequest{Name: f.typed.name, Note: f.typed.note, Tags: f.typed.tags}
	if c, ok := f.chosen(); ok {
		req.Upstream, req.Credential = c.upstream.ID, c.credential.ID
	}
	if l, _ := f.lifetime(); l.seconds != 0 {
		req.TTLSeconds = &l.seconds
	}
	if f.typed.capMicro > 0 {
		req.Policy = capPolicy(f.typed.capMicro)
	}
	return req
}

// capPolicy is the policy of a new key with a daily cap.
func capPolicy(micro int64) json.RawMessage {
	return json.RawMessage(`{"daily_cap_micro":` + strconv.FormatInt(micro, 10) + `}`)
}

// check finds what is wrong with the form, field by field.
func (s *Server) checkKeyForm(ctx context.Context, f *keyForm) error {
	if _, ok := f.chosen(); !ok {
		f.problems["credential"] = "Choose the upstream the key forwards to."
	}
	if _, ok := f.lifetime(); !ok {
		f.problems["ttl"] = "Choose one of the lifetimes."
	}
	if problem := f.capProblem(); problem != "" {
		f.problems["daily_cap"] = problem
	}
	for _, p := range admin.CheckKeyRequest(f.request()) {
		f.problems[p.Field] = sentence(p.Message) + "."
	}
	if f.typed.name != "" && f.problems["name"] == "" {
		taken, err := s.auth.ListKeys(ctx, admin.KeyQuery{Name: f.typed.name})
		if err != nil {
			return err
		}
		if len(taken.Keys) > 0 {
			f.problems["name"] = "A key that is not revoked already has this name. Choose another."
		}
	}
	return nil
}

// newKeyBody is the form, empty, for the page that offers it.
func (s *Server) newKeyBody(ctx context.Context, flow keyFlow) (templ.Component, error) {
	f, err := s.readKeyForm(ctx, flow, nil)
	if err != nil {
		return nil, err
	}
	return keyFormBody(f), nil
}

func createKeyConfirmation(f *keyForm) confirmation {
	c, _ := f.chosen()
	l, _ := f.lifetime()
	t := f.typed
	title := "Create the key " + t.name + "?"
	if t.name == "" {
		title = "Create a key without a name?"
	}
	with := "forwards to " + c.upstream.Name
	if len(c.upstream.Credentials) > 1 {
		with += " with the credential " + c.credential.Name
	}
	does := []string{
		"Creates a virtual key that " + with + ".",
		"Shows you the key once, with the lines to paste into your app.",
		"The key stops working " + l.words + ".",
	}
	open := "It starts open to any address, so it is listed as at risk until its policy says otherwise."
	switch {
	case t.capMicro > 0:
		does = append(does, "It starts with a daily spend cap of $"+exactDollars(t.capMicro)+". "+cappedNote, open)
	case c.upstream.Metered():
		does = append(does, "It starts open to any address and with no spend cap, so it is listed as at risk until its policy says otherwise.")
	default:
		if t.typedCap != "" {
			does = append(does, "No spend cap is set: "+unpricedUpstream)
		}
		does = append(does, open)
	}
	return confirmation{id: "create-key", title: title, submit: "Create key", action: f.flow.path, cancel: f.flow.back,
		does:     does,
		spares:   []string{"The provider’s own key stays in kman: the app never sees it.", "Other keys are not touched."},
		undoable: true, undo: "Disable or revoke the key. A key cannot be deleted: its history stays.",
		command: cmdCreateKey(t), fields: keyFormFields(t), also: changeButton(), needScript: true, asked: true}
}

// takeNewKey takes a POST of the flow: a review of the form, a change of mind,
// or the creation.
func (s *Server) takeNewKey(w http.ResponseWriter, r *http.Request, flow keyFlow) {
	form, ok := changeForm(w, r)
	if !ok {
		return
	}
	// show draws the page around part of the flow.
	show := func(body templ.Component, status int) {
		v, err := flow.page(r.Context(), body)
		if err != nil {
			s.respond(w, r, flow.section, s.errorView(r, err))
			return
		}
		v.status, v.path = status, flow.at
		s.respond(w, r, flow.section, v)
	}
	if form.Get("change") != "" || form.Get("step") != "create" {
		f, err := s.readKeyForm(r.Context(), flow, form)
		if err == nil && form.Get("change") == "" {
			err = s.checkKeyForm(r.Context(), f)
		}
		switch {
		case err != nil:
			s.respond(w, r, flow.section, s.errorView(r, err))
		case form.Get("change") != "":
			show(keyFormBody(f), http.StatusOK)
		case len(f.problems) > 0:
			show(keyFormBody(f), http.StatusBadRequest)
		default:
			show(inlineConfirm(createKeyConfirmation(f)), http.StatusOK)
		}
		return
	}
	var made *admin.CreatedKey
	takeChange(s, w, r, change[*keyForm]{
		section: flow.section, secret: true, missing: missingKey,
		read: func(ctx context.Context) (*keyForm, error) { return s.readKeyForm(ctx, flow, form) },
		do: func(ctx context.Context, f *keyForm, _ url.Values) (outcome, error) {
			if _, ok := f.chosen(); !ok {
				return outcome{}, formError("That upstream or credential is not there any more. Nothing was created.")
			}
			if _, ok := f.lifetime(); !ok {
				return outcome{}, formError("That is not a lifetime this form offers. Nothing was created.")
			}
			if f.capProblem() != "" {
				return outcome{}, formError("That daily cap cannot be set on this upstream. Nothing was created.")
			}
			got, err := s.auth.CreateKey(ctx, f.request())
			if err != nil {
				return outcome{}, err
			}
			made = &got
			return outcome{secrets: newKeySecret(got)}, nil
		},
		show: func(f *keyForm, refused *failure) view {
			if made != nil {
				v, err := flow.made(r.Context(), *made)
				if err != nil {
					// The secret is shown whatever else fails.
					s.log.Error("dashboard request failed", "route", flow.path)
					v = view{title: "Key created", path: keyPath(made.Key.ID), pane: keyMadeUnread()}
				}
				return v
			}
			f.refused = refused
			v, err := flow.page(r.Context(), keyFormBody(f))
			if err != nil {
				return s.errorView(r, err)
			}
			v.path = flow.at
			return v
		},
	})
}

// newKeySecret is the show-once modal of a new key.
func newKeySecret(k admin.CreatedKey) *secretView {
	label := keyLabel(k.Key.Name, k.Key.ID)
	baseURL := ""
	if k.ProxyURL != "" {
		baseURL = k.ProxyURL + k.SDKBasePath
	}
	secret := string(k.Secret)
	return &secretView{title: "Your new key: " + label, note: "Give it to your app in place of the provider’s own key.",
		secrets: []shownSecret{{name: label, value: secret, about: appLinesBlock(appLines(k.SDKEnv, baseURL, secret))}}}
}

// --- /ui/keys/new -------------------------------------------------------------

func (s *Server) newKeyFlow() keyFlow {
	return keyFlow{section: "keys", path: newKeyPath, at: newKeyPath, back: "/ui/keys",
		page: func(_ context.Context, body templ.Component) (view, error) {
			return view{title: "Create a key", pane: newKeyPane(body)}, nil
		},
		made: func(ctx context.Context, k admin.CreatedKey) (view, error) {
			p, err := s.readKeyPage(ctx, k.Key.ID)
			if err != nil {
				return view{}, err
			}
			return p.view(), nil
		},
	}
}

func (s *Server) newKeyView(r *http.Request) (view, error) {
	flow := s.newKeyFlow()
	body, err := s.newKeyBody(r.Context(), flow)
	if err != nil {
		return view{}, err
	}
	return flow.page(r.Context(), body)
}

func (s *Server) newKeyChange(w http.ResponseWriter, r *http.Request, _ admin.DashboardSession) {
	s.takeNewKey(w, r, s.newKeyFlow())
}

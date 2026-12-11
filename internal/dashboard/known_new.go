package dashboard

// Adding a known source: a form, a review that says what it will quieten, and
// the source.

import (
	"context"
	"net/http"
	"net/url"
	"slices"
	"strings"

	"github.com/a-h/templ"

	"github.com/kiranscript/kman/internal/admin"
)

const newSourcePath = sourcesPath + "/new"

// A sourceKind is a kind of known source, as the form offers it. covers says
// what one of the kind quietens.
type sourceKind struct{ kind, label, covers string }

var sourceKindChoices = []sourceKind{
	{"cidr", "Network (address range)", "A request from inside it raises no location rule at all, whatever else is new about it."},
	{"country", "Country", "Only a new country is covered: a new network, network operator or program in the same request can still open an incident."},
	{"asn", "Network operator (AS number)", "Only a new network operator is covered: a new country, network or program in the same request can still open an incident."},
	{"client", "Program", "Only a new program is covered. A program’s name is its own claim, which a thief can copy."},
}

// A newSource is a known source to be added, as its form says.
type newSource struct{ kind, value, label, key string }

type sourceForm struct {
	typed newSource
	// keys are those a source can be for alone.
	keys []admin.Key
	// problems are what is wrong, by field.
	problems map[string]string
	// refused says why adding was not done.
	refused *failure
}

func (s *Server) readSourceForm(ctx context.Context, form url.Values) (*sourceForm, error) {
	keys, err := s.auth.ListKeys(ctx, admin.KeyQuery{})
	if err != nil {
		return nil, err
	}
	trim := func(name string) string { return strings.TrimSpace(form.Get(name)) }
	f := &sourceForm{problems: map[string]string{},
		typed: newSource{kind: form.Get("kind"), value: trim("value"), label: trim("label"), key: form.Get("key")}}
	for _, k := range keys.Keys {
		if k.Status != admin.KeyRevoked && k.Kind != canaryKind {
			f.keys = append(f.keys, k)
		}
	}
	return f, nil
}

func (f *sourceForm) kind() (sourceKind, bool) {
	i := slices.IndexFunc(sourceKindChoices, func(k sourceKind) bool { return k.kind == f.typed.kind })
	if i < 0 {
		return sourceKind{}, false
	}
	return sourceKindChoices[i], true
}

// key is the key the source is for alone, if the form offers it.
func (f *sourceForm) key() (admin.Key, bool) {
	i := slices.IndexFunc(f.keys, func(k admin.Key) bool { return k.ID == f.typed.key })
	if i < 0 {
		return admin.Key{}, false
	}
	return f.keys[i], true
}

// offered says why the form could not have been filled as it was, and "" when it
// could.
func (f *sourceForm) offered() string {
	if _, ok := f.kind(); !ok {
		return chooseKind
	}
	if _, ok := f.key(); !ok && f.typed.key != "" {
		return chooseScope
	}
	return ""
}

const (
	chooseKind  = "Choose what it is."
	chooseScope = "Choose which keys it applies to: that key is not one it can be added for."
)

func (f *sourceForm) request() admin.AddKnownSourceRequest {
	return admin.AddKnownSourceRequest{Kind: f.typed.kind, Value: f.typed.value, Label: f.typed.label, Key: f.typed.key}
}

func checkSourceForm(_ context.Context, f *sourceForm) (bool, error) {
	for _, p := range admin.CheckKnownSource(f.request()) {
		f.problems[p.Field] = sentence(p.Message) + "."
	}
	if _, ok := f.kind(); !ok {
		delete(f.problems, "value") // what it should look like depends on the kind
		f.problems["kind"] = chooseKind
	}
	if _, ok := f.key(); !ok && f.typed.key != "" {
		f.problems["key"] = chooseScope
	}
	return len(f.problems) == 0, nil
}

func addSourceConfirmation(f *sourceForm) confirmation {
	kind, _ := f.kind()
	t := f.typed
	value := t.value
	if t.kind == "asn" {
		value = strings.TrimPrefix(strings.ToLower(value), "as")
	}
	scope := "every key"
	if k, ok := f.key(); ok {
		scope = "the key " + admin.KeyLabel(k.Name, "", k.ID)
	}
	return confirmation{id: "add-source", title: "Add the known source " + t.label + "?", submit: "Add known source",
		action: newSourcePath, cancel: sourcesPath,
		does: []string{"Use from " + sourceWhat(admin.KnownSource{Kind: t.kind, Value: value}) + " never counts as a new location, for " + scope + ".", kind.covers},
		spares: []string{"It refuses nothing and allows nothing: it only quietens the location rules.", "Never silences a canary.",
			"Incidents already open stay open."},
		undoable: true, undo: "Remove it on the Known sources page.",
		command: cmdAddKnownSource(t.kind, t.value, t.label, t.key), fields: sourceFormFields(t), also: changeButton(), asked: true}
}

func (s *Server) newSourceFlow() formFlow[*sourceForm] {
	return formFlow[*sourceForm]{section: "keys", path: newSourcePath,
		page: func(body templ.Component) view {
			return view{title: "Add a known source", pane: newSourcePane(body)}
		},
		read: s.readSourceForm, check: checkSourceForm, body: sourceFormBody, confirm: addSourceConfirmation,
	}
}

func (s *Server) newSourceView(r *http.Request) (view, error) {
	return s.newSourceFlow().show(r.Context(), nil)
}

// addSource takes a POST of the form of a new known source.
func (s *Server) addSource(w http.ResponseWriter, r *http.Request, _ admin.DashboardSession) {
	form, ok := changeForm(w, r)
	flow := s.newSourceFlow()
	if !ok || review(s, w, r, form, flow) {
		return
	}
	takeChange(s, w, r, change[*sourceForm]{
		section: "keys", missing: missingSource,
		read: func(ctx context.Context) (*sourceForm, error) { return s.readSourceForm(ctx, form) },
		do: func(ctx context.Context, f *sourceForm, _ url.Values) (outcome, error) {
			if problem := f.offered(); problem != "" {
				return outcome{}, formError(problem + " Nothing was added.")
			}
			_, err := s.auth.AddKnownSource(ctx, f.request())
			return outcome{toast: "Known source added."}, err
		},
		show: func(f *sourceForm, refused *failure) view {
			if refused == nil {
				p, err := s.readKnown(r.Context())
				if err != nil {
					return s.errorView(r, err)
				}
				return p.view()
			}
			f.refused = refused
			v := flow.page(sourceFormBody(f))
			v.path = newSourcePath
			return v
		},
	})
}

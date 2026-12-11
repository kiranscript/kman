package dashboard

// Creating a canary: a form that says where it will be planted, a review, and
// the lines to plant, shown once.

import (
	"context"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"unicode"

	"github.com/a-h/templ"

	"github.com/kiranscript/kman/internal/admin"
)

const newCanaryPath = canariesPath + "/new"

// A canaryFormat is a form the lines to plant come in. into says where lines of
// it go.
type canaryFormat struct{ format, label, into string }

// canaryFormats are those the form offers, the one kman uses unless told first.
var canaryFormats = []canaryFormat{
	{admin.FormatEnv, "Lines for a .env file", "Add the lines to a .env file, beside an app’s real settings."},
	{admin.FormatShell, "Lines for a shell profile", "Add the lines to a shell profile, such as ~/.bashrc, or to a script that sets a machine up."},
	{admin.FormatMCP, "A block for an MCP client’s config", "Merge the block into an MCP client’s configuration file."},
	{admin.FormatCI, "Commands for a CI secret (GitHub Actions)", "Run the commands in the repository’s folder, with the GitHub CLI. In another CI system, add a secret and a variable of the same names and values."},
}

// defaultCanaryVar is the variable the lines set unless another is asked for.
const defaultCanaryVar = "OPENAI_API_KEY"

type canaryForm struct {
	typed newCanary
	// typedTags and typedIgnore are the lists as typed.
	typedTags, typedIgnore string
	// problems are what is wrong, by field.
	problems map[string]string
	// refused says why creating was not done.
	refused *failure
}

// listOf reads a list typed with commas or spaces between its parts.
func listOf(typed string) []string {
	return strings.FieldsFunc(typed, func(r rune) bool { return r == ',' || unicode.IsSpace(r) })
}

// readCanaryForm reads what was typed. The empty form starts with kman's
// address as the server knows it, as the OpenAI SDKs are told it.
func (s *Server) readCanaryForm(ctx context.Context, form url.Values) (*canaryForm, error) {
	f := &canaryForm{problems: map[string]string{}}
	if form == nil {
		list, err := s.auth.ListCanaries(ctx)
		if err != nil {
			return nil, err
		}
		if list.ProxyURL != "" {
			f.typed.baseURL = list.ProxyURL + "/v1"
		}
		return f, nil
	}
	trim := func(name string) string { return strings.TrimSpace(form.Get(name)) }
	f.typedTags, f.typedIgnore = trim("tags"), trim("ignore")
	f.typed = newCanary{name: trim("name"), planted: trim("planted"), format: form.Get("format"), variable: trim("var"), baseURL: trim("base_url"),
		tags: listOf(f.typedTags), ignore: listOf(f.typedIgnore)}
	if f.typed.format == admin.FormatEnv {
		f.typed.format = ""
	}
	return f, nil
}

func (f *canaryForm) format() (canaryFormat, bool) {
	want := f.typed.format
	if want == "" {
		want = admin.FormatEnv
	}
	i := slices.IndexFunc(canaryFormats, func(c canaryFormat) bool { return c.format == want })
	if i < 0 {
		return canaryFormats[0], false
	}
	return canaryFormats[i], true
}

// moreOpen says one of the further options is filled in or wrong, so that they
// are shown.
func (f *canaryForm) moreOpen() bool {
	return f.typed.variable != "" || f.typedTags != "" || f.typedIgnore != "" ||
		f.problems["var"] != "" || f.problems["tags"] != "" || f.problems["ignore"] != ""
}

func (f *canaryForm) request() admin.CreateCanaryRequest {
	t := f.typed
	return admin.CreateCanaryRequest{Name: t.name, Planted: t.planted, Format: t.format, Var: t.variable, BaseURL: t.baseURL, Tags: t.tags, Ignore: t.ignore}
}

// canaryFieldWords say what is wrong with a field in place of the admin
// service's words, where those name what the form does not.
var canaryFieldWords = map[string]string{
	"format":   "Choose one of the formats.",
	"var":      "Use capital letters, digits and “_”, starting with a letter, such as OPENAI_API_KEY.",
	"base_url": "Use an http or https address of at most 256 characters, with no user name, spaces or quotes, such as https://kman.example.com/v1.",
}

func (s *Server) checkCanaryForm(ctx context.Context, f *canaryForm) (bool, error) {
	for _, p := range admin.CheckCanaryRequest(f.request()) {
		words, ok := canaryFieldWords[p.Field]
		if !ok {
			words = sentence(p.Message) + "."
		}
		f.problems[p.Field] = words
	}
	if f.typed.name != "" && f.problems["name"] == "" {
		taken, err := s.auth.ListKeys(ctx, admin.KeyQuery{Name: f.typed.name})
		if err != nil {
			return false, err
		}
		if len(taken.Keys) > 0 {
			f.problems["name"] = "A key or canary that is not revoked already has this name. Choose another."
		}
	}
	return len(f.problems) == 0, nil
}

// whoCanSetItOff says what the address in the lines means for whether a thief's
// use of them ever reaches kman.
func whoCanSetItOff(baseURL string) string {
	switch {
	case baseURL == "":
		return "The lines hold no address of kman’s, so the canary fires only if the thief already knows where kman is."
	case admin.ReachesOnlyItsOwnMachine(baseURL):
		return "The lines tell whoever reads them to call " + baseURL + ". That address reaches kman only from its own machine, so a thief elsewhere cannot set the canary off. Change it unless that is what you want."
	}
	return "The lines tell whoever reads them to call " + baseURL + ". The canary fires only if that address reaches kman from where they are."
}

func createCanaryConfirmation(f *canaryForm) confirmation {
	t := f.typed
	title := "Create the canary " + t.name + "?"
	if t.name == "" {
		title = "Create a canary without a name?"
	}
	does := []string{
		"Makes a key that forwards nothing. Its first use raises a critical alert that names where it is planted: " + t.planted,
		"Shows you the lines to plant, once.",
		whoCanSetItOff(t.baseURL),
	}
	if len(t.ignore) > 0 {
		does = append(does, "Use from "+strings.Join(t.ignore, ", ")+" does not set it off.")
	}
	return confirmation{id: "create-canary", title: title, submit: "Create canary", action: newCanaryPath, cancel: canariesPath,
		does: does,
		spares: []string{"No upstream, credential or other key is touched.",
			"Nothing in the lines says what they are: not the name, the place or the tags. The key never expires."},
		undoable: true, undo: "Revoke the canary. It cannot be deleted: its history stays.",
		command: cmdCreateCanary(t), fields: canaryFormFields(f), also: changeButton(), needScript: true, asked: true}
}

func (s *Server) newCanaryFlow() formFlow[*canaryForm] {
	return formFlow[*canaryForm]{section: "keys", path: newCanaryPath,
		page: func(body templ.Component) view {
			return view{title: "New canary", pane: newCanaryPane(body)}
		},
		read: s.readCanaryForm, check: s.checkCanaryForm, body: canaryFormBody, confirm: createCanaryConfirmation,
	}
}

func (s *Server) newCanaryView(r *http.Request) (view, error) {
	return s.newCanaryFlow().show(r.Context(), nil)
}

// canarySecret is the show-once modal of a new canary: the lines to plant, which
// hold its key.
func canarySecret(c admin.CreatedCanary) *secretView {
	f := canaryForm{typed: newCanary{format: c.Format}}
	format, _ := f.format()
	// With no name there is nothing to add: the note says where it goes.
	title := "Plant the canary"
	if c.Canary.Name != "" {
		title += " " + c.Canary.Name
	}
	return &secretView{title: title,
		note: "Put this where you said you would: " + c.Canary.Planted,
		secrets: []shownSecret{{name: "What to plant", copyLabel: "Copy what to plant", value: c.Snippet,
			about: plantingAdvice(format)}}}
}

// createCanary takes a POST of the form of a new canary.
func (s *Server) createCanary(w http.ResponseWriter, r *http.Request, _ admin.DashboardSession) {
	form, ok := changeForm(w, r)
	flow := s.newCanaryFlow()
	if !ok || review(s, w, r, form, flow) {
		return
	}
	var made *admin.CreatedCanary
	takeChange(s, w, r, change[*canaryForm]{
		section: "keys", secret: true, missing: missingKey,
		read: func(ctx context.Context) (*canaryForm, error) { return s.readCanaryForm(ctx, form) },
		do: func(ctx context.Context, f *canaryForm, _ url.Values) (outcome, error) {
			got, err := s.auth.CreateCanary(ctx, f.request())
			if err != nil {
				return outcome{}, err
			}
			made = &got
			return outcome{secrets: canarySecret(got)}, nil
		},
		show: func(f *canaryForm, refused *failure) view {
			if made != nil {
				p, err := s.readKeyPage(r.Context(), made.Canary.ID)
				if err != nil {
					// The lines are shown whatever else fails.
					s.log.Error("dashboard request failed", "route", newCanaryPath)
					return view{title: "Canary created", path: keyPath(made.Canary.ID), pane: canaryMadeUnread()}
				}
				return p.view()
			}
			f.refused = refused
			v := flow.page(canaryFormBody(f))
			v.path = newCanaryPath
			return v
		},
	})
}

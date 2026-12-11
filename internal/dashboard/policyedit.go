package dashboard

// Editing a key's policy and expiry, at /ui/keys/<id>/edit: a form, a review
// that says what would change, warns when the key would be at risk and shows the
// command, and the one update that saves it. The update is held to the revision
// the review was made at, so a change made elsewhere meanwhile is never written
// over: the page then shows both.

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/a-h/templ"

	"github.com/kiranscript/kman/internal/admin"
)

// maxPolicyForm bounds the form: it holds a policy twice, as it is typed and as
// it was stored, and the longest policy kman keeps is a few tens of KiB.
const maxPolicyForm = 512 << 10

func editKeyPath(id string) string { return keyPath(id) + "/edit" }

// editPath reads /ui/keys/<id>/edit, and /ui/keys/<id>/edit/<field>, which
// opens the form at a field.
func editPath(path string) (id, field string, ok bool) {
	rest, ok := strings.CutPrefix(path, "/ui/keys/")
	parts := strings.Split(rest, "/")
	if !ok || len(parts) < 2 || len(parts) > 3 || parts[0] == "" || parts[1] != "edit" {
		return "", "", false
	}
	if len(parts) == 3 {
		if field = parts[2]; !slices.Contains(editFocus, field) {
			return "", "", false
		}
	}
	return parts[0], field, true
}

// newExpiries are the expiries the form offers; the first keeps the key's.
var newExpiries = []lifetime{
	{"", "Keep it as it is", "", 0},
	{"1d", "1 day from now", "1 day", day},
	{"7d", "7 days from now", "7 days", 7 * day},
	{"30d", "30 days from now", "30 days", 30 * day},
	{"90d", "90 days from now", "90 days", 90 * day},
	{"180d", "180 days from now", "180 days", 180 * day},
}

// A keyAsRead is what of a key the form edits, as it stood when it was read.
type keyAsRead struct {
	revision string
	policy   json.RawMessage
	expires  time.Time
}

func asRead(k admin.Key) keyAsRead { return keyAsRead{k.Revision, k.Policy, k.ExpiresAt} }

// expiresText is the expiry as the form carries it, to the instant.
func (k keyAsRead) expiresText() string { return k.expires.UTC().Format(time.RFC3339Nano) }

// An editPage is the page of the form as it stands.
type editPage struct {
	key      admin.Key
	upstream admin.Upstream
	policy   keyPolicy // as stored now
	now      time.Time
	// base is the key as the form was filled from it.
	base  keyAsRead
	typed policyDraft
	ttl   string
	// problems are what is wrong, by field.
	problems map[string]string
	// refused says why saving was not done.
	refused *failure
	// conflict is what changed elsewhere since the form was filled.
	conflict []bothValues
	// note is what to know before going on, and unchanged says the form changes
	// nothing.
	note      string
	unchanged bool
	// confirm, when set, is the review, shown in place of the form.
	confirm *confirmation
	// focus is the field the form was opened at, if at one.
	focus string
	// networks are those the form offers to lock the key to.
	networks networkOffers
}

func (p *editPage) label() string { return admin.KeyLabel(p.key.Name, "", p.key.ID) }
func (p *editPage) metered() bool { return p.upstream.ID == "" || p.upstream.Metered() }

func (s *Server) readEditPage(ctx context.Context, id string) (*editPage, error) {
	p := &editPage{now: clock(ctx), problems: map[string]string{}}
	var err error
	if p.key, err = s.auth.GetKey(ctx, admin.KeyRef{ID: id}); err != nil {
		return nil, err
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
	if p.networks, err = s.readNetworkOffers(ctx, id, p.policy.AllowedCIDRs); err != nil {
		return nil, err
	}
	return p, nil
}

// fill fills the form with the key as it stands.
func (p *editPage) fill() {
	p.base, p.typed, p.ttl = asRead(p.key), draftOf(p.policy), ""
}

func (p *editPage) view() view {
	return view{title: "Edit the policy of " + visible(p.label()), pane: editPane(p), path: editKeyPath(p.key.ID)}
}

// keyInstead is the key's own page, for a key whose policy cannot be edited.
func (s *Server) keyInstead(ctx context.Context, id string, refused *failure) (view, error) {
	p, err := s.readKeyPage(ctx, id)
	if err != nil {
		return view{}, err
	}
	p.refused = refused
	return p.view(), nil
}

func (s *Server) editView(r *http.Request, id, focus string) (view, error) {
	p, err := s.readEditPage(r.Context(), id)
	if isNotFound(err) {
		return missingKey(), nil
	} else if err != nil {
		return view{}, err
	}
	if !editable(p.key) {
		return s.keyInstead(r.Context(), id, nil)
	}
	p.fill()
	p.focus = focus
	return p.view(), nil
}

// editUpdates tell an open form how the key stands now, beside the form, which
// they leave as it is.
func (s *Server) editUpdates(ctx context.Context, id string) ([]update, error) {
	k, err := s.auth.GetKey(ctx, admin.KeyRef{ID: id})
	if isNotFound(err) {
		return nil, nil
	} else if err != nil {
		return nil, err
	}
	u, err := regionUpdate(ctx, "policy-state", editStateOf(k))
	return []update{u}, err
}

// editStateOf says how the key stands now, beside its form, which depends on its
// revision, and on its not being revoked.
func editStateOf(k admin.Key) templ.Component {
	if k.Status == admin.KeyRevoked {
		return editState(admin.KeyRevoked, true)
	}
	return editState(k.Revision, false)
}

// postedForm reads the form as it was sent, into the page.
func (p *editPage) postedForm(form url.Values) error {
	expires, err := time.Parse(time.RFC3339Nano, form.Get("was_expires"))
	was := json.RawMessage(form.Get("was_policy"))
	if _, policyErr := readPolicy(was); err != nil || policyErr != nil {
		return formError("The form is not one this page sent. Open it again.")
	}
	p.base = keyAsRead{revision: form.Get("revision"), policy: was, expires: expires}
	p.typed = policyDraft{}
	for _, f := range policyFields() {
		p.typed[f.name] = strings.TrimSpace(strings.ReplaceAll(form.Get(f.name), "\r\n", "\n"))
	}
	p.ttl = form.Get("ttl")
	return nil
}

func (p *editPage) newExpiry() (lifetime, bool) {
	i := slices.IndexFunc(newExpiries, func(l lifetime) bool { return l.flag == p.ttl })
	if i < 0 {
		return newExpiries[0], false
	}
	return newExpiries[i], true
}

// editChange takes a POST of the form: a review, a change of mind, or the save.
func (s *Server) editChange(w http.ResponseWriter, r *http.Request, id string) {
	form, ok := limitedForm(w, r, maxPolicyForm)
	if !ok {
		return
	}
	answer := func(v view, status int) {
		v.status = status
		s.respond(w, r, "keys", v)
	}
	failed := func(err error) {
		if isNotFound(err) {
			s.respond(w, r, "keys", missingKey())
		} else {
			s.respond(w, r, "keys", s.errorView(r, err))
		}
	}
	p, err := s.readEditPage(r.Context(), id)
	if err != nil {
		failed(err)
		return
	}
	if !editable(p.key) || p.policy.unknown {
		refused := failure{title: "That was not done", happened: "This key’s policy cannot be changed here any more. Nothing was changed.",
			next: "This page shows how the key stands now."}
		var v view
		if editable(p.key) { // its page says why the form is not offered
			p.fill()
			p.refused = &refused
			v = p.view()
		} else if v, err = s.keyInstead(r.Context(), id, &refused); err != nil {
			failed(err)
			return
		}
		answer(v, http.StatusConflict)
		return
	}
	if err := p.postedForm(form); err != nil {
		refused, status := s.notDone(s.match(r.Method, r.URL.Path).path, err)
		p.fill()
		p.refused = &refused
		answer(p.view(), status)
		return
	}
	switch {
	case form.Get("change") != "":
		answer(p.view(), http.StatusOK)
	case form.Get("step") == "save":
		s.saveKey(w, r, p, form.Get("if_revision"))
	default:
		status, err := p.review(r.Context(), s.auth)
		if err != nil {
			failed(err)
			return
		}
		answer(p.view(), status)
	}
}

// A policyPreviewer says what a policy would refuse of what a key sends.
type policyPreviewer interface {
	PreviewKeyPolicy(context.Context, admin.PolicyPreviewRequest) (admin.PolicyPreview, error)
}

// review draws what the form comes to against the key as it stands: what changed
// elsewhere, what is wrong, or what saving would change.
func (p *editPage) review(ctx context.Context, previews policyPreviewer) (status int, err error) {
	was, err := readPolicy(p.base.policy)
	if err != nil {
		return 0, err
	}
	if p.compare(was) {
		return http.StatusConflict, nil
	}
	if p.base.revision != p.key.Revision {
		p.note = "The learning period or the detection rules of this key changed elsewhere since you opened the form. Saving keeps them."
	}
	p.base = asRead(p.key)
	next, rows, problems, err := proposed(p.key.Policy, p.typed)
	if err != nil {
		return 0, err
	}
	p.problems = problems
	expiry, offered := p.newExpiry()
	if !offered {
		p.problems["ttl"] = "Choose one of the expiries."
	}
	switch {
	case len(p.problems) > 0:
		return http.StatusBadRequest, nil
	case len(rows) == 0 && expiry.seconds == 0:
		p.unchanged = true
		return http.StatusOK, nil
	}
	var preview admin.PolicyPreview
	if len(rows) > 0 {
		// A policy kman will not take is refused when it is saved, with why.
		var ae *admin.Error
		preview, err = previews.PreviewKeyPolicy(ctx, admin.PolicyPreviewRequest{ID: p.key.ID, Policy: next})
		if err != nil && !(errors.As(err, &ae) && ae.Code == admin.CodeInvalid) {
			return 0, err
		}
	}
	c, err := p.confirmation(next, rows, expiry, preview)
	if err != nil {
		return 0, err
	}
	p.confirm = &c
	return http.StatusOK, nil
}

func expiryNow(k admin.Key) string {
	if k.Expired {
		return "The key ran out "
	}
	return "The key now runs out "
}

// A bothValues is a setting as it was when the form was filled, as it is stored
// now and as the form has it.
type bothValues struct {
	label, opened, stored, typed string
	// elsewhere says it changed elsewhere since the form was filled.
	elsewhere bool
}

// compare finds what the form edits that changed elsewhere since it was filled.
// If anything did, the page shows both, and the form keeps what the operator
// typed: a field they left alone takes the stored value, so that saving does not
// put the old one back.
func (p *editPage) compare(was keyPolicy) bool {
	var rows []bothValues
	changed := false
	merged := policyDraft{}
	for _, f := range policyFields() {
		before, stored, typed := f.text(was), f.text(p.policy), p.typed[f.name]
		elsewhere, mine := before != stored, typed != before
		merged[f.name] = typed
		if !elsewhere && !mine {
			continue
		}
		changed = changed || elsewhere
		row := bothValues{label: f.label, opened: f.say(was), stored: f.say(p.policy), elsewhere: elsewhere}
		switch {
		case !mine:
			row.typed, merged[f.name] = "You left it: now the stored value", stored
		case typed == "":
			row.typed = "Emptied"
		default:
			row.typed = strings.Join(onlyLines(typed), ", ")
		}
		rows = append(rows, row)
	}
	moved := !p.base.expires.Equal(p.key.ExpiresAt)
	if expiry, _ := p.newExpiry(); moved || (changed && expiry.seconds != 0) {
		row := bothValues{label: "Expiry", opened: exactTime(p.base.expires), stored: exactTime(p.key.ExpiresAt), elsewhere: moved,
			typed: "You left it as it is"}
		if expiry.seconds != 0 {
			row.typed = expiry.label
		}
		rows = append(rows, row)
	}
	if !changed && !moved {
		return false
	}
	p.conflict, p.typed, p.base = rows, merged, asRead(p.key)
	return true
}

// confirmation is the review of what saving would do.
func (p *editPage) confirmation(next json.RawMessage, rows []changedSetting, expiry lifetime, preview admin.PolicyPreview) (confirmation, error) {
	policy, ttl := "", expiry.flag
	if len(rows) > 0 {
		policy = string(next)
	}
	expires := p.key.ExpiresAt
	if expiry.seconds != 0 {
		expires = p.now.Add(time.Duration(expiry.seconds) * time.Second)
		rows = append(rows, changedSetting{"Expiry", exactTime(p.key.ExpiresAt), exactTime(expires) + ", " + expiry.words + " from when you save"})
	}
	warnings, risky, err := p.warnings(next, expires, preview)
	if err != nil {
		return confirmation{}, err
	}
	does := []string{"Holds the key to its new settings from its next request. A request already running finishes."}
	switch {
	case p.key.Status == admin.KeyDisabled:
		does = []string{"Saves the new settings. The key stays disabled: they hold from when you enable it."}
	case p.key.Expired && expiry.seconds == 0:
		does = []string{"Saves the new settings. The key has expired: it stays refused until it has a new expiry."}
	}
	if expiry.seconds != 0 {
		does = append(does, "Moves the expiry. After it, every request is refused with 401 key_expired.")
	}
	return confirmation{id: "edit-policy", title: "Save the changes to " + p.label() + "?", submit: "Save changes", danger: risky,
		action: editKeyPath(p.key.ID), cancel: keyPath(p.key.ID), asked: true,
		detail: editReview(rows, warnings, p.note),
		does:   does,
		spares: []string{"The key and its secret: apps keep the one they have.", "Its name, note, tags, spend and history.",
			"Its learning period and detection rules, which this form does not edit."},
		undoable: true, undo: "Edit it again. Requests it refused or let through meanwhile stay so.",
		command:     cmdUpdateKey(p.key.ID, policy, ttl, p.base.revision),
		commandNote: "With --if-revision, kman refuses it if the key’s policy or expiry changed after this review.",
		fields:      editFields(p, "save"), also: changeButton()}, nil
}

// An editWarning is something a save would bring that the operator may not want.
type editWarning struct {
	title string
	// term is a word of the glossary the warning uses, to explain beside it.
	term  string
	lines []string
	// refused are requests that would be refused, and after what follows them.
	refused []refusedLine
	after   string
}

// riskAfterEdit says what a reason to be at risk means for the key being saved.
func riskAfterEdit(r admin.KeyRisk) string {
	if r.Reason == admin.RiskNearSpendCap && r.Used >= 1 {
		return "kman refuses its requests as soon as you save, until that day or month ends"
	}
	return riskAdvice[r.Reason]
}

// warnings are what to think about before saving next and expires. risky says the
// save adds a reason for the key to be at risk.
func (p *editPage) warnings(next json.RawMessage, expires time.Time, preview admin.PolicyPreview) (out []editWarning, risky bool, err error) {
	before, err := p.risksWith(p.key.Policy, p.key.ExpiresAt)
	if err != nil {
		return nil, false, err
	}
	after, err := p.risksWith(next, expires)
	if err != nil {
		return nil, false, err
	}
	var added []string
	for _, r := range after {
		had := slices.ContainsFunc(before, func(b admin.KeyRisk) bool {
			return b.Reason == r.Reason && (r.Reason != admin.RiskNearSpendCap || (b.Period == r.Period && (b.Used >= 1) == (r.Used >= 1)))
		})
		if !had {
			added = append(added, riskText(r, p.now)+": "+riskAfterEdit(r)+".")
		}
	}
	if len(added) > 0 {
		title := "Saving makes this a" // the term completes it
		if len(before) > 0 {
			title = "Saving adds to why this is a"
		}
		out = append(out, editWarning{title: title, term: "Key at risk", lines: added})
	}
	policy, err := readPolicy(next)
	if err != nil {
		return nil, false, err
	}
	if !p.metered() && (policy.DailyCapMicro > 0 || policy.MonthlyCapMicro > 0 || len(policy.AllowedModels) > 0) {
		out = append(out, editWarning{title: "Every request will be refused", lines: []string{unmeteredWarning}})
	} else if w, ok := refusedWarning(preview, p.upstream.Name); ok {
		out = append(out, w)
	}
	return out, len(out) > 0, nil
}

const unmeteredWarning = "kman cannot price requests to this upstream, so a key on it with a spend cap or a model list " +
	"has every request refused with 403 unmetered_request."

// risksWith is why the key would be at risk with a policy and an expiry, judged
// as a key that can be used: a disabled one is judged as it would be enabled.
func (p *editPage) risksWith(raw json.RawMessage, expires time.Time) ([]admin.KeyRisk, error) {
	policy, err := readPolicy(raw)
	if err != nil {
		return nil, err
	}
	k := p.key
	k.Policy, k.Status, k.ExpiresAt = raw, admin.KeyActive, expires
	if !expires.After(p.now) {
		k.ExpiresAt = time.Time{}
	}
	var spend admin.KeySpend
	if k.Spend != nil {
		spend = *k.Spend
	}
	spend.Today.CapMicro, spend.Month.CapMicro = policy.DailyCapMicro, policy.MonthlyCapMicro
	k.Spend = &spend
	return admin.KeyRisks(k, p.metered(), p.now)
}

// saveKey makes the update the review showed: the policy reviewed with what the
// form changes of it, held to the revision of the review.
func (s *Server) saveKey(w http.ResponseWriter, r *http.Request, p *editPage, reviewed string) {
	route := s.match(r.Method, r.URL.Path).path
	answer := func(status int) {
		v := p.view()
		v.status = status
		s.respond(w, r, "keys", v)
	}
	next, rows, problems, err := proposed(p.base.policy, p.typed)
	if err != nil {
		s.respond(w, r, "keys", s.errorView(r, err))
		return
	}
	expiry, offered := p.newExpiry()
	if !offered || len(problems) > 0 || reviewed == "" {
		refused, status := s.notDone(route, formError("The form is not as it was reviewed. Nothing was changed: review it again."))
		p.refused, p.problems = &refused, problems
		answer(status)
		return
	}
	req := admin.KeyUpdate{ID: p.key.ID, IfRevision: reviewed}
	if len(rows) > 0 {
		req.Policy = next
	}
	if expiry.seconds != 0 {
		req.TTLSeconds = &expiry.seconds
	}
	_, err = s.auth.UpdateKey(r.Context(), req)
	// The key is read again: for the page it is now, or to say why not.
	now, readErr := s.readEditPage(r.Context(), p.key.ID)
	if readErr == nil {
		p.key, p.policy, p.upstream = now.key, now.policy, now.upstream
	}
	var ae *admin.Error
	switch {
	case err == nil:
		v, readErr := s.keyInstead(r.Context(), p.key.ID, nil)
		if readErr != nil {
			s.respond(w, r, "keys", s.errorView(r, readErr))
			return
		}
		v.pane = templ.Join(v.pane, done("Saved. The key is held to it from its next request."))
		s.respond(w, r, "keys", v)
	case errors.As(err, &ae) && ae.Code == admin.CodeConflict && readErr == nil && editable(p.key) && p.key.Revision != reviewed:
		p.base.revision = reviewed
		if _, err := p.review(r.Context(), s.auth); err != nil {
			s.respond(w, r, "keys", s.errorView(r, err))
			return
		}
		if p.conflict == nil {
			p.refused = &failure{title: "Nothing was saved yet", happened: "The key changed after your review, in a setting this form does not edit.",
				next: "Check the review again, and save."}
		}
		answer(http.StatusConflict)
	default:
		refused, status := s.notDone(route, err)
		if readErr == nil && !editable(p.key) {
			v, readErr := s.keyInstead(r.Context(), p.key.ID, &refused)
			if readErr == nil {
				v.status = status
				s.respond(w, r, "keys", v)
				return
			}
		}
		p.refused = &refused
		// kman's refusal names the setting it is about: mark its field.
		if ae != nil && ae.Code == admin.CodeInvalid {
			for _, f := range policyFields() {
				if strings.Contains(ae.Message, f.key) {
					p.problems[f.name] = "kman refused this setting: see why above."
				}
			}
			if req.TTLSeconds != nil && strings.Contains(ae.Message, "outlive") {
				p.problems["ttl"] = "Choose a nearer expiry."
			}
		}
		answer(status)
	}
}

package dashboard

// Alert channels, under Needs attention (ADR 0018): the channels there are, a
// new one, a test alert and a removal. A channel's address is a secret: it is
// typed without echo, and no page holds it afterwards.

import (
	"context"
	"net/http"
	"net/url"
	"slices"
	"strings"

	"github.com/a-h/templ"

	"github.com/kiranscript/kman/internal/admin"
)

const (
	alertsPath     = "/ui/alerts"
	newChannelPath = alertsPath + "/new"
)

// alertsAdmin names the commands the pages of alert channels use.
type alertsAdmin interface {
	ListChannels(context.Context) (admin.ChannelList, error)
	AddChannel(context.Context, admin.AddChannelRequest) (admin.CreatedChannel, error)
	TestChannel(context.Context, admin.ChannelRef) (admin.ChannelTestResult, error)
	RemoveChannel(context.Context, admin.ChannelRef) (admin.Channel, error)
}

// A channel is one as the templates name it.
type channel = admin.Channel

type alertsPage struct {
	channels []channel
	// asked is the channel whose test or removal is being confirmed, by id, and
	// action which of the two.
	asked, action string
	// refused says why the change just asked for was not made.
	refused *failure
}

func (s *Server) readAlerts(ctx context.Context) (*alertsPage, error) {
	list, err := s.auth.ListChannels(ctx)
	if err != nil {
		return nil, err
	}
	return &alertsPage{channels: list.Channels}, nil
}

func (p *alertsPage) channel(id string) (channel, bool) {
	i := slices.IndexFunc(p.channels, func(c channel) bool { return c.ID == id })
	if i < 0 {
		return channel{}, false
	}
	return p.channels[i], true
}

func (p *alertsPage) view() view {
	return view{title: "Alert channels", pane: alertsPane(p), path: alertsPath}
}

// The actions on a channel, as its paths name them.
const (
	testAction   = "test"
	removeAction = "remove"
)

// channelPath opens the confirmation of an action on a channel, and takes it by
// POST.
func channelPath(id, action string) string { return alertsPath + "/" + id + "/" + action }

func parseChannelPath(path string) (id, action string, ok bool) {
	rest, ok := strings.CutPrefix(path, alertsPath+"/")
	id, action, found := strings.Cut(rest, "/")
	return id, action, ok && found && id != "" && (action == testAction || action == removeAction)
}

func (p *alertsPage) confirmation(c channel) confirmation {
	if p.action == removeAction {
		return removeChannelConfirmation(c, len(p.channels) == 1)
	}
	return testChannelConfirmation(c)
}

func testChannelConfirmation(c channel) confirmation {
	return confirmation{id: "test-channel", title: "Send a test alert to " + c.Name + "?", submit: "Send test alert",
		action: channelPath(c.ID, testAction), cancel: alertsPath, asked: true,
		does:     []string{"Sends one test alert to " + c.Host + " now, whatever the channel’s minimum severity."},
		spares:   []string{"Nothing is changed, and no other channel hears of it."},
		undoable: false, undo: "A message that was sent cannot be taken back.",
		command: cmdTestChannel(c.Name)}
}

func removeChannelConfirmation(c channel, only bool) confirmation {
	does := []string{"Sends the channel to " + c.Host + " one last alert saying it is being removed, then removes it and wipes its address. Alerts still waiting for it are given up."}
	if only {
		does = append(does, "It is your only channel: from then on kman tells nobody about a leak.")
	} else {
		does = append(does, "The other channels are told that it was removed, if they take high severity.")
	}
	return confirmation{id: "remove-channel", title: "Remove the alert channel " + c.Name + "?", submit: "Remove channel", danger: true,
		action: channelPath(c.ID, removeAction), cancel: alertsPath, asked: true, typedName: c.Name,
		does: does, spares: []string{"No key, upstream or incident is changed.", "Other channels stay."},
		undoable: false, undo: "The address is wiped. Add the channel again with its address; a webhook gets a new signing secret.",
		command: cmdRemoveChannel(c.Name)}
}

func missingChannel() view {
	return view{title: "No such channel", status: http.StatusNotFound, pane: errorState(failure{
		title:    "No such channel",
		happened: "There is no alert channel at this address.",
		next:     "It may have been removed already. Look at the ones there are.",
		command:  cmdListChannels(),
		home:     true,
	})}
}

// alertsView is the channels, and at a channel's path the confirmation of what
// that path names.
func (s *Server) alertsView(r *http.Request) (view, error) {
	p, err := s.readAlerts(r.Context())
	if err != nil {
		return view{}, err
	}
	if r.URL.Path != alertsPath {
		id, action, ok := parseChannelPath(r.URL.Path)
		if _, there := p.channel(id); !ok || !there {
			return missingChannel(), nil
		}
		p.asked, p.action = id, action
	}
	return p.view(), nil
}

// channelChange takes the confirmation of a test or a removal.
func (s *Server) channelChange(w http.ResponseWriter, r *http.Request, _ admin.DashboardSession) {
	id, action, ok := parseChannelPath(r.URL.Path)
	if !ok {
		s.respond(w, r, "attention", missingChannel())
		return
	}
	takeChange(s, w, r, change[*alertsPage]{
		section: "attention", missing: missingChannel, read: s.readAlerts,
		do: func(ctx context.Context, p *alertsPage, form url.Values) (outcome, error) {
			c, there := p.channel(id)
			if !there {
				return outcome{}, formError("That channel is no longer there. Nothing was done.")
			}
			if action == removeAction {
				if err := typedName(form, c.Name); err != nil {
					return outcome{}, err
				}
				_, err := s.auth.RemoveChannel(ctx, admin.ChannelRef{Ref: c.ID})
				return outcome{toast: "Channel removed."}, err
			}
			got, err := s.auth.TestChannel(ctx, admin.ChannelRef{Ref: c.ID})
			if err == nil && !got.OK {
				err = formError("The test alert did not arrive: " + got.Error)
			}
			return outcome{toast: "Test alert delivered to " + c.Name + "."}, err
		},
		show: func(p *alertsPage, refused *failure) view {
			p.refused = refused
			// What was refused can be tried again where it was asked.
			if _, there := p.channel(id); refused != nil && there {
				p.asked, p.action = id, action
			}
			return p.view()
		},
	})
}

// --- A new channel ------------------------------------------------------------

type channelForm struct {
	name, kind, minSeverity string
	warnings                bool
	// problems are what is wrong, by field; "url" is the address's.
	problems map[string]string
	// refused says why adding was not done.
	refused *failure
}

// channelKinds and channelSeverities are what the form offers, the default
// first.
var (
	channelKinds      = []struct{ value, label, name string }{{"slack", "Slack incoming webhook", "Slack"}, {"webhook", "Signed webhook", "Signed webhook"}}
	channelSeverities = []struct{ value, label string }{{"medium", "Medium and above"}, {"low", "Low and above: everything"},
		{"high", "High and above"}, {"critical", "Critical only"}}
)

// kindName is what a channel's kind is called beside its name.
func kindName(kind string) string {
	for _, k := range channelKinds {
		if k.value == kind {
			return k.name
		}
	}
	return kind
}

func takesWords(minSeverity string) string {
	if minSeverity == "critical" {
		return "Critical only"
	}
	return sentence(minSeverity) + " and above"
}

func (s *Server) readChannelForm(_ context.Context, form url.Values) (*channelForm, error) {
	if form == nil {
		return &channelForm{kind: "slack", minSeverity: "medium", warnings: true, problems: map[string]string{}}, nil
	}
	return &channelForm{name: strings.TrimSpace(form.Get("name")), kind: form.Get("kind"), minSeverity: form.Get("min_severity"),
		warnings: form.Get("warnings") != "", problems: map[string]string{}}, nil
}

func (f *channelForm) request(address string) admin.AddChannelRequest {
	return admin.AddChannelRequest{Name: f.name, Kind: f.kind, URL: admin.Secret(address), MinSeverity: f.minSeverity, LifecycleAlerts: &f.warnings}
}

func (s *Server) checkChannelForm(ctx context.Context, f *channelForm) (bool, error) {
	for _, p := range admin.CheckChannelRequest(f.request("")) {
		f.problems[p.Field] = sentence(p.Message) + "."
	}
	if f.problems["name"] == "" {
		there, err := s.auth.ListChannels(ctx)
		if err != nil {
			return false, err
		}
		if slices.ContainsFunc(there.Channels, func(c channel) bool { return c.Name == f.name }) {
			f.problems["name"] = "A channel already has this name. Choose another."
		}
	}
	return len(f.problems) == 0, nil
}

func addChannelConfirmation(f *channelForm) confirmation {
	takes := "Alerts of every severity go to it."
	if f.minSeverity != "low" {
		takes = "Alerts of severity " + f.minSeverity + " and above go to it."
	}
	if f.warnings {
		takes += " So do spend and lifecycle warnings of those severities."
	}
	does := []string{
		"Seals the address you give here. kman never shows it again, on this page or in a terminal.",
		takes,
		"An alert names your keys and says where requests came from, client addresses included, and where a canary is planted. Send them only where you trust.",
	}
	if f.kind == "webhook" {
		does = append(does, "Shows you the secret that signs each request, once.")
	}
	return confirmation{id: "add-channel", title: "Add the alert channel " + f.name + "?", submit: "Add channel",
		action: newChannelPath, cancel: alertsPath, does: does,
		spares:   []string{"Nothing is sent until something happens, or you send a test alert.", "No key, upstream or other channel is touched."},
		undoable: true, undo: "Remove the channel.",
		command: cmdAddChannelWith(f), commandNote: "The command asks for the address: a secret is never part of a command.",
		fields: channelFields(f), also: changeButton(), needScript: true, asked: true}
}

func (s *Server) newChannelFlow() formFlow[*channelForm] {
	return formFlow[*channelForm]{section: "attention", path: newChannelPath,
		page: func(body templ.Component) view {
			return view{title: "New alert channel", pane: newChannelPane(body)}
		},
		read: s.readChannelForm, check: s.checkChannelForm, body: channelFormBody, confirm: addChannelConfirmation,
	}
}

func (s *Server) newChannelView(r *http.Request) (view, error) {
	return s.newChannelFlow().show(r.Context(), nil)
}

// addChannel takes a POST of the form of a new channel.
func (s *Server) addChannel(w http.ResponseWriter, r *http.Request, _ admin.DashboardSession) {
	form, ok := changeForm(w, r)
	flow := s.newChannelFlow()
	if !ok || review(s, w, r, form, flow) {
		return
	}
	var added *admin.CreatedChannel
	takeChange(s, w, r, change[*channelForm]{
		section: "attention", secret: true, missing: missingChannel,
		read: func(ctx context.Context) (*channelForm, error) { return s.readChannelForm(ctx, form) },
		do: func(ctx context.Context, f *channelForm, form url.Values) (outcome, error) {
			got, err := s.auth.AddChannel(ctx, f.request(strings.TrimSpace(form.Get("url"))))
			if err != nil {
				return outcome{}, err
			}
			added = &got
			out := outcome{toast: "Channel added. Send it a test alert to check that it arrives."}
			if got.SigningSecret != "" {
				out.secrets = signingSecretView(got)
			}
			return out, nil
		},
		show: func(f *channelForm, refused *failure) view {
			if added != nil {
				p, err := s.readAlerts(r.Context())
				if err != nil {
					// The signing secret is shown whatever else fails.
					s.log.Error("dashboard request failed", "route", newChannelPath)
					p = &alertsPage{channels: []channel{added.Channel}}
				}
				return p.view()
			}
			// The confirmation again, for the address to be typed again.
			f.refused = refused
			v := flow.page(inlineConfirm(addChannelConfirmation(f)))
			if refused != nil {
				v.pane = templ.Join(refusal(*refused), v.pane)
			}
			v.path = newChannelPath
			return v
		},
	})
}

func signingSecretView(c admin.CreatedChannel) *secretView {
	return &secretView{title: "The signing secret of " + c.Channel.Name,
		note:    "Give it to what receives the webhook, which checks each request’s signature with it. kman will not show it again.",
		secrets: []shownSecret{{name: c.Channel.Name, copyLabel: "Copy the signing secret", value: string(c.SigningSecret)}}}
}

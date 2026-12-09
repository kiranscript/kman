package dashboard

import (
	"net/url"
	"sync"
)

func init() {
	// adding fills the form of a new channel.
	adding := func(typed url.Values) func(*live) (string, url.Values) {
		return func(*live) (string, url.Values) {
			form := url.Values{"step": {"review"}}
			for name, v := range typed {
				form[name] = v
			}
			return newChannelPath, form
		}
	}
	// onChannel adds a channel and opens a confirmation on it.
	onChannel := func(action, address string) func(*live) string {
		return func(d *live) string {
			return channelPath(d.channelTo("ops", address).ID, action)
		}
	}
	// Each install's channel ends at a receiver of its own, which is what a test
	// alert leaves a mark on.
	var receivers sync.Map
	const address = "https://hooks.slack.example/services/T000/B000/s3cr3t"
	commandCases = append(commandCases,
		commandCase{name: "add an alert channel", calls: "AddChannel",
			review: adding(url.Values{"name": {"ops"}, "kind": {"slack"}, "min_severity": {"medium"}, "warnings": {"on"}}),
			typed:  []string{"url", address}, input: address},
		commandCase{name: "add an alert channel with everything", calls: "AddChannel",
			review: adding(url.Values{"name": {"pager"}, "kind": {"webhook"}, "min_severity": {"critical"}}),
			typed:  []string{"url", address}, input: address},
		commandCase{name: "send a test alert", calls: "TestChannel",
			seed: func(d *live) string {
				rec := newReceiver(d.t)
				receivers.Store(d, rec)
				return channelPath(d.channelTo("ops", rec.url).ID, testAction)
			},
			left: func(d *live) []string {
				rec, _ := receivers.Load(d)
				var out []string
				for _, body := range rec.(*receiver).received() {
					out = append(out, timestamps.ReplaceAllString(body, "<time>"))
				}
				return out
			}},
		commandCase{name: "remove an alert channel", calls: "RemoveChannel", seed: onChannel(removeAction, address),
			typed: []string{"confirm_name", "ops"}},
	)
}

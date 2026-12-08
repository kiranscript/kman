package dashboard

import (
	"context"

	"github.com/kiranscript/kman/internal/admin"
)

// What the alert channel pages may call (ADR 0018): the channels, adding one,
// sending one a test alert and removing one. Nothing changes a channel's
// address, and nothing reads one.
func init() {
	allowedCommands = append(allowedCommands, "AddChannel", "ListChannels", "RemoveChannel", "TestChannel")
	changingCommands = append(changingCommands, "AddChannel", "RemoveChannel", "TestChannel")
}

func (a readsOnly) AddChannel(context.Context, admin.AddChannelRequest) (admin.CreatedChannel, error) {
	a.t.Error("read request tried to add an alert channel")
	return admin.CreatedChannel{}, nil
}
func (a readsOnly) RemoveChannel(context.Context, admin.ChannelRef) (admin.Channel, error) {
	a.t.Error("read request tried to remove an alert channel")
	return admin.Channel{}, nil
}
func (a readsOnly) TestChannel(context.Context, admin.ChannelRef) (admin.ChannelTestResult, error) {
	a.t.Error("read request tried to send a test alert")
	return admin.ChannelTestResult{}, nil
}

package dashboard

import (
	"time"

	"github.com/kiranscript/kman/internal/store"
)

// What only the alert channel pages show: a channel's name and host, which an
// admin command would check and the store does not, and why it last failed,
// which may repeat what the far end says.
const (
	hostileChannel     hostileField = "channel-name"
	hostileChannelHost hostileField = "channel-host"
	hostileFailure     hostileField = "channel-failure"
)

const hostileChannelID = "ch_hostile"

// aHostileChannel adds a channel made of payloads, with an alert given up on,
// and opens path.
func aHostileChannel(path string) func(b *browser, h hostileInstall) {
	return func(b *browser, h hostileInstall) {
		now := time.Now()
		if err := h.d.db.Do(b.t.Context(), func(tx *store.Tx) error {
			var key store.DataKey
			key, err := tx.CurrentDataKey()
			if err != nil {
				return err
			}
			if _, err := tx.CreateAlertChannel(store.AlertChannel{ID: hostileChannelID, Name: payload(hostileChannel), Kind: "slack",
				ConfigCiphertext: []byte("sealed"), Nonce: []byte("nonce"), DataKeyID: key.ID, DisplayHost: payload(hostileChannelHost),
				MinSeverity: "medium", CreatedAt: now, UpdatedAt: now}); err != nil {
				return err
			}
			a, err := tx.EnqueueAlert(store.OutboxAlert{ChannelID: hostileChannelID, Kind: "audit", PayloadJSON: "{}", CreatedAt: now})
			if err != nil {
				return err
			}
			return tx.AlertFailed(a.ID, now, payload(hostileFailure))
		}); err != nil {
			b.t.Fatal(err)
		}
		b.open(h.d, path)
	}
}

func init() {
	at := func(path string) func(hostileInstall) string { return func(hostileInstall) string { return path } }
	fields := []hostileField{hostileChannel, hostileChannelHost, hostileFailure}
	remove := channelPath(hostileChannelID, removeAction)
	hostilePages = append(hostilePages,
		hostilePage{name: "alert channels", path: at(alertsPath), shows: fields, reach: aHostileChannel(alertsPath)},
		// The channel is not there until reach makes it.
		hostilePage{name: "alert channels, confirming a removal", path: at(alertsPath), also: func(hostileInstall) []string { return []string{remove} },
			shows: fields, reach: aHostileChannel(remove)},
	)
}

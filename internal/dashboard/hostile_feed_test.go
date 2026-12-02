package dashboard

import (
	"net/netip"
	"time"

	"github.com/kiranscript/kman/internal/events"
	"github.com/kiranscript/kman/internal/store"
)

// The live feed, the audit log and the prices: every column of the two tables,
// read from the store and from the live stream.
func init() {
	// everyColumn is a request of the hostile key whose every field is a
	// payload, and which looks like what its incident saw.
	everyColumn := func(h hostileInstall, ago time.Duration) store.EventRow {
		return store.EventRow{Time: time.Now().Add(-ago), Kind: "blocked", KeyID: h.key, ClientIP: payload(hostileAddress), Country: payload(hostileCountry),
			ASN: 64500, ASOrg: payload(hostileASOrg), Client: payload(hostileClient), Operation: payload(hostileMethod) + " " + payload(hostilePath),
			Model: payload(hostileModel), Status: 403, BlockedCode: payload(hostileCode)}
	}
	// stored puts requests in the store, which a page then reads.
	stored := func(b *browser, h hostileInstall, rows ...store.EventRow) {
		h.d.record(rows...)
	}
	fromTheStore := []hostileField{hostileKeyName, hostileClient, hostileMethod, hostilePath, hostileModel, hostileASOrg, hostileCountry, hostileAddress,
		hostileCode, hostileRule, hostileCanaryName}
	hostilePages = append(hostilePages,
		hostilePage{name: "live feed", path: func(hostileInstall) string { return "/ui/feed" }, shows: fromTheStore,
			reach: func(b *browser, h hostileInstall) {
				stored(b, h, everyColumn(h, 0))
				b.until("the request", rowsReading(visible(payload(hostileCode)))+` > 0`)
			}},
		hostilePage{name: "live feed, a request as it happens", path: func(hostileInstall) string { return "/ui/feed" },
			shows: []hostileField{hostileKeyName, hostileClient, hostileMethod, hostilePath, hostileModel, hostileASOrg, hostileCountry, hostileCode},
			reach: func(b *browser, h hostileInstall) {
				b.liveUpdates()
				h.d.bus.Emit(events.Event{Time: time.Now(), Kind: events.KindBlocked, KeyID: h.key, ClientIP: netip.MustParseAddr("198.51.100.77"),
					Country: payload(hostileCountry), ASN: 64500, ASOrg: payload(hostileASOrg), Client: payload(hostileClient), Method: payload(hostileMethod),
					Path: payload(hostilePath), Model: payload(hostileModel), Status: 403, BlockedCode: payload(hostileCode)})
				b.until("the request", rowsReading("198.51.100.77")+` === 1`)
			}},
		hostilePage{name: "audit log", path: func(hostileInstall) string { return "/ui/audit" },
			shows: []hostileField{hostileActor, hostileAction, hostileBefore, hostileAfter, hostileKeyName, hostileUpstream, hostileCredential, hostileCanaryName},
			reach: func(b *browser, h hostileInstall) {
				b.run(`document.querySelectorAll('details').forEach((d) => { d.open = true })`)
			}},
		hostilePage{name: "audit log, an entry as it is made", path: func(hostileInstall) string { return "/ui/audit" },
			shows: []hostileField{hostileActor, hostileAction, hostileBefore, hostileAfter},
			reach: func(b *browser, h hostileInstall) {
				b.liveUpdates()
				if err := h.d.db.Do(b.t.Context(), func(tx *store.Tx) error {
					_, err := tx.AppendAudit(store.AuditEntry{TS: time.Now(), Actor: payload(hostileActor), Action: payload(hostileAction),
						TargetKind: payload(hostileAction), TargetID: payload(hostileAfter), AfterJSON: `{"live":true}`, BeforeJSON: `"` + "x" + `"`, ClientIP: payload(hostileAddress)})
					return err
				}); err != nil {
					b.t.Fatal(err)
				}
				b.until("the entry", rowsReading(visible(payload(hostileAddress)))+` === 1`)
				b.run(`document.querySelectorAll('details').forEach((d) => { d.open = true })`)
			}},
		hostilePage{name: "models without a price", path: func(hostileInstall) string { return pricesPath },
			shows: []hostileField{hostileModel, hostileUpstream, hostileKeyName},
			reach: func(b *browser, h hostileInstall) {
				e := everyColumn(h, 0)
				e.BlockedCode = unpricedCode
				stored(b, h, e)
				b.until("the model", `!!document.querySelector('.unpriced')`)
			}},
		hostilePage{name: "needs attention, a model without a price", path: func(hostileInstall) string { return "/ui/" },
			shows: []hostileField{hostileModel},
			reach: func(b *browser, h hostileInstall) {
				e := everyColumn(h, 0)
				e.BlockedCode = unpricedCode
				stored(b, h, e)
				b.until("the model", `!!document.querySelector('#row-attention-prices')`)
				// The row came by a live update, into a list the pointer is not on.
			}},
	)
}

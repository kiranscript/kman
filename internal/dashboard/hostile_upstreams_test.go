package dashboard

import (
	"encoding/json"
	"time"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/store"
)

// What only the upstream pages show: where an upstream is, which an admin
// command would check and the store does not.
const (
	hostileHost     hostileField = "base-url-host"
	hostileBasePath hostileField = "base-url-path"
	hostilePathRule hostileField = "path-rule"
	hostileHeader   hostileField = "auth-header"
	hostileSDKEnv   hostileField = "sdk-env"
)

// moreOfAnUpstream puts payloads where the hostile upstream forwards to, and
// opens path.
func moreOfAnUpstream(path func(h hostileInstall, u admin.Upstream) string) func(b *browser, h hostileInstall) {
	return func(b *browser, h hostileInstall) {
		t := b.t
		u := hostileUpstreamOf(h)
		if err := h.d.db.Do(t.Context(), func(tx *store.Tx) error {
			row, err := tx.Upstream(u.ID)
			if err != nil {
				return err
			}
			rules, err := json.Marshal([]string{payload(hostilePathRule)})
			if err != nil {
				return err
			}
			auth, err := json.Marshal(admin.Auth{Style: "header", Header: payload(hostileHeader)})
			if err != nil {
				return err
			}
			row.Host, row.SDKBasePath, row.SDKEnv = payload(hostileHost), payload(hostileBasePath), payload(hostileSDKEnv)
			row.PathAllowlistJSON, row.AuthJSON = string(rules), string(auth)
			_, err = tx.UpdateUpstream(row)
			return err
		}); err != nil {
			t.Fatal(err)
		}
		b.open(h.d, path(h, u))
	}
}

// hostileUpstreamOf is the upstream whose name is a payload.
func hostileUpstreamOf(h hostileInstall) admin.Upstream {
	list, err := h.d.svc.ListUpstreams(h.d.asOwner(h.d.t.Context()))
	if err != nil || len(list.Upstreams) == 0 {
		h.d.t.Fatal("no upstream", err)
	}
	return list.Upstreams[0]
}

func init() {
	// A hostile name is no part of an address: the upstream is reached by id.
	page := func(h hostileInstall) string { return upstreamsPath + "/" + hostileUpstreamOf(h).ID }
	setup := func(h hostileInstall) string { return newUpstreamPath + "/" + hostileUpstreamOf(h).ID }
	confirming := func(h hostileInstall) string {
		return page(h) + "/compromise/" + hostileUpstreamOf(h).Credentials[0].ID
	}
	to := func(path func(hostileInstall) string) func(hostileInstall, admin.Upstream) string {
		return func(h hostileInstall, _ admin.Upstream) string { return path(h) }
	}
	// compromising confirms the compromise that is open, typing the name as the
	// page shows it.
	compromising := func(b *browser, h hostileInstall) {
		b.settled()
		b.run(`const name = document.querySelector('#compromise-name'); name.value = name.dataset.confirmName; name.dispatchEvent(new Event('input', {bubbles: true}));
			document.querySelector('#compromise-secret').value = 'sk-new-0123456789abcdefghij'`)
		b.click(submitButton)
		b.until("the secrets", secretShown)
	}
	hostilePages = append(hostilePages,
		hostilePage{name: "upstreams", path: func(hostileInstall) string { return upstreamsPath },
			shows: []hostileField{hostileUpstream, hostileHost},
			reach: moreOfAnUpstream(to(func(hostileInstall) string { return upstreamsPath }))},
		hostilePage{name: "upstream", path: page, also: func(h hostileInstall) []string { return []string{upstreamsPath} },
			shows: []hostileField{hostileUpstream, hostileCredential, hostileKeyName, hostileHost, hostileBasePath, hostilePathRule, hostileHeader},
			reach: moreOfAnUpstream(to(page))},
		hostilePage{name: "upstream, confirming a compromise", path: confirming, shows: []hostileField{hostileUpstream, hostileCredential, hostileKeyName}},
		hostilePage{name: "upstream, a compromise’s secrets", path: confirming, also: func(h hostileInstall) []string { return []string{page(h)} },
			shows: []hostileField{hostileCredential, hostileKeyName, hostileKeyNote, hostileKeyTag, hostileClient}, reach: compromising},
		hostilePage{name: "connecting, the first request", path: setup,
			also:  func(h hostileInstall) []string { return []string{setup(h) + "/" + h.key} },
			shows: []hostileField{hostileUpstream, hostileCredential, hostileBasePath, hostileSDKEnv, hostileClient, hostileMethod, hostilePath},
			reach: moreOfAnUpstream(func(h hostileInstall, _ admin.Upstream) string { return setup(h) + "/" + h.key })},
		hostilePage{name: "connecting, a refused request", path: setup, shows: []hostileField{hostileCode, hostileClient, hostileMethod, hostilePath},
			reach: func(b *browser, h hostileInstall) {
				k, err := h.d.svc.CreateKey(h.d.asOwner(b.t.Context()), admin.CreateKeyRequest{Name: "refused-app", Upstream: hostileUpstreamOf(h).ID})
				if err != nil {
					b.t.Fatal(err)
				}
				h.d.events(store.EventRow{Time: time.Now(), Kind: "blocked", KeyID: k.Key.ID, Client: payload(hostileClient),
					Operation: payload(hostileMethod) + " " + payload(hostilePath), Status: 403, BlockedCode: payload(hostileCode)})
				b.open(h.d, setup(h)+"/"+k.Key.ID)
			},
			also: func(h hostileInstall) []string {
				list, err := h.d.svc.ListKeys(h.d.asOwner(h.d.t.Context()), admin.KeyQuery{Name: "refused-app"})
				if err != nil || len(list.Keys) != 1 {
					h.d.t.Fatal("no key", err)
				}
				return []string{setup(h) + "/" + list.Keys[0].ID}
			}},
		hostilePage{name: "connecting, the credential of a bare upstream", path: func(hostileInstall) string { return upstreamsPath },
			also: func(h hostileInstall) []string {
				list, err := h.d.svc.ListUpstreams(h.d.asOwner(h.d.t.Context()))
				if err != nil {
					h.d.t.Fatal(err)
				}
				var paths []string
				for _, u := range list.Upstreams {
					paths = append(paths, newUpstreamPath+"/"+u.ID)
				}
				return paths
			},
			shows: []hostileField{hostileUpstream, hostileCredential},
			reach: func(b *browser, h hostileInstall) {
				ctx := h.d.asOwner(b.t.Context())
				bare, err := h.d.svc.AddUpstream(ctx, admin.AddUpstreamRequest{Name: "bare", Preset: "anthropic"})
				if err != nil {
					b.t.Fatal(err)
				}
				if err := h.d.db.Do(b.t.Context(), func(tx *store.Tx) error {
					row, err := tx.Upstream(bare.ID)
					if err != nil {
						return err
					}
					row.Name = payload(hostileUpstream) + " " + payload(hostileCredential)
					_, err = tx.UpdateUpstream(row)
					return err
				}); err != nil {
					b.t.Fatal(err)
				}
				b.open(h.d, newUpstreamPath+"/"+bare.ID)
			}},
	)
}

package dashboard

import "net/url"

func init() {
	page := func(h hostileInstall, below string) string { return "/ui/keys/" + h.key + below }
	both := func(h hostileInstall) []string { return []string{page(h, "/edit")} }
	// editing gives the hostile key its policy of payloads and opens the form.
	editing := func(b *browser, h hostileInstall) {
		moreOfAKey(b, h)
		b.open(h.d, page(h, "/edit"))
	}
	shows := []hostileField{hostileKeyName, hostileModel, hostileNetwork}
	hostilePages = append(hostilePages,
		hostilePage{name: "policy form", path: func(h hostileInstall) string { return page(h, "") }, also: both,
			shows: []hostileField{hostileKeyName, hostileUpstream, hostileCredential, hostileModel, hostileNetwork}, reach: editing},
		hostilePage{name: "policy review", path: func(h hostileInstall) string { return page(h, "") }, also: both, shows: shows,
			reach: func(b *browser, h hostileInstall) {
				editing(b, h)
				b.fill(url.Values{"models": {""}, "cidrs": {""}, "rpm": {"5"}})
				b.reviewPolicy(policyReview)
			}},
		// The paths and models of what the key sent are the app's to choose.
		hostilePage{name: "policy review, requests it would refuse", path: func(h hostileInstall) string { return page(h, "/edit") },
			shows: []hostileField{hostileKeyName, hostileMethod, hostilePath},
			reach: func(b *browser, _ hostileInstall) {
				b.fill(url.Values{"paths": {"POST /v1/chat/completions"}})
				b.reviewPolicy(policyReview)
			}},
		hostilePage{name: "policy review, models it would refuse", path: func(h hostileInstall) string { return page(h, "/edit") },
			shows: []hostileField{hostileKeyName, hostileModel},
			reach: func(b *browser, _ hostileInstall) {
				b.fill(url.Values{"daily_cap": {"5"}})
				b.reviewPolicy(policyReview)
			}},
		hostilePage{name: "policy form, payloads typed into it", path: func(h hostileInstall) string { return page(h, "/edit") },
			shows: []hostileField{hostileKeyName},
			reach: func(b *browser, _ hostileInstall) {
				typed := url.Values{}
				for _, f := range policyFields() {
					typed.Set(f.name, payload(hostileDetail))
				}
				b.fill(typed)
				b.reviewPolicy(`!!document.querySelector('.pane-body .field-error')`)
			}},
		// The key is given the payloads while the form is open on what it held.
		hostilePage{name: "policy changed under the form", path: func(h hostileInstall) string { return page(h, "/edit") },
			also: func(h hostileInstall) []string { return []string{page(h, "")} }, shows: shows,
			reach: func(b *browser, h hostileInstall) {
				moreOfAKey(b, h)
				b.open(h.d, page(h, "/edit"))
				b.fill(url.Values{"rpm": {"5"}})
				b.run(`const was = document.querySelector('#policy-form [name="was_policy"]'); was.value = '{}'`)
				b.reviewPolicy(policyConflict)
			}},
	)
}

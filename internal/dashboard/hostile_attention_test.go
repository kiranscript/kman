package dashboard

import "strconv"

// The pages of Needs attention and of incidents.
func init() {
	incident := func(h hostileInstall) string { return incidentPath(h.incident) }
	// confirming opens one of the incident's confirmations.
	confirming := func(action string, shows ...hostileField) hostilePage {
		return hostilePage{name: "incident, confirming " + action, shows: shows,
			path: func(h hostileInstall) string { return incidentPath(h.incident) + "/" + action }}
	}
	// secretOf confirms an action that makes secrets, and leaves them shown.
	secretOf := func(action string, typed func(h hostileInstall) map[string]string) func(*browser, hostileInstall) {
		return func(b *browser, h hostileInstall) {
			b.settled()
			if typed != nil {
				for field, value := range typed(h) {
					b.run(`const f = document.querySelector('.pane-body [name="` + field + `"]'); f.value = ` + quoteJS(value) + `; f.dispatchEvent(new Event('input', {bubbles: true}))`)
				}
			}
			b.click(submitButton)
			b.until("the secret", secretShown)
		}
	}
	evidence := []hostileField{hostileAddress, hostileNetwork, hostileUsual, hostileCountry, hostileASOrg, hostileClient, hostileObserved, hostileBaseline, hostileDetail, hostileRule}
	hostilePages = append(hostilePages,
		hostilePage{name: "needs attention", path: func(hostileInstall) string { return "/ui/" },
			shows: []hostileField{hostileKeyName, hostileCanaryName, hostilePlanted, hostileRule}},
		hostilePage{name: "incident", path: incident,
			shows: append([]hostileField{hostileKeyName, hostileUpstream, hostileCredential, hostileActor, hostileAction}, evidence...),
			reach: func(b *browser, _ hostileInstall) {
				b.run(`document.querySelectorAll('details').forEach((d) => { d.open = true })`)
			}},
		hostilePage{name: "canary incident", path: func(h hostileInstall) string { return incidentPath(h.canaryIncident) },
			shows: []hostileField{hostileCanaryName, hostilePlanted, hostileClient, hostileActor, hostileAction}},
		hostilePage{name: "a row opened in place", path: func(hostileInstall) string { return "/ui/" },
			also:  func(h hostileInstall) []string { return []string{incidentPath(h.canaryIncident)} },
			shows: []hostileField{hostilePlanted},
			reach: func(b *browser, h hostileInstall) {
				b.click(`a.row[href="` + incidentPath(h.canaryIncident) + `"]`)
				b.until("the pane", `!!document.querySelector('.planted')`)
			}},
		confirming("acknowledge", hostileKeyName),
		confirming("this-was-me", hostileCountry, hostileASOrg, hostileClient),
		confirming("disable", hostileKeyName),
		confirming("enable"),
		confirming("revoke", hostileKeyName),
		confirming("compromise", hostileKeyName, hostileCredential, hostileUpstream),
		confirming("resolve", hostileKeyName),
		hostilePage{name: "incident, a rotated key's secret", shows: []hostileField{hostileKeyName, hostileKeyNote, hostileKeyTag, hostileClient},
			path:  func(h hostileInstall) string { return incidentPath(h.incident) + "/rotate" },
			also:  func(h hostileInstall) []string { return []string{incidentPath(h.incident)} },
			reach: secretOf("rotate", nil)},
		hostilePage{name: "incident, the secrets after a compromise", shows: []hostileField{hostileKeyName, hostileKeyNote, hostileKeyTag, hostileCredential},
			path: func(h hostileInstall) string { return incidentPath(h.incident) + "/compromise" },
			also: func(h hostileInstall) []string { return []string{incidentPath(h.incident)} },
			reach: secretOf("compromise", func(hostileInstall) map[string]string {
				return map[string]string{"confirm_name": visible(payload(hostileCredential)), "secret": "sk-replacement-0123456789abcdef"}
			})},
		hostilePage{name: "no such incident", path: func(h hostileInstall) string { return "/ui/incidents/" + strconv.FormatInt(h.canaryIncident+100, 10) }},
	)
}

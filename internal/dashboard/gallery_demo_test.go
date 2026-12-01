package dashboard

// kman demo's pages: the banner on every page, and the first step. The
// accessibility test reads them and the screenshots show them.

import (
	"time"

	"github.com/kiranscript/kman/internal/store"
)

// theDemo is a dashboard that says it is the demo, over an install in the state
// kman demo leaves it: a leak of each kind that kman notices, the decoy's last.
func theDemo(b *browser, path string) *live {
	d := serveDashboard(b.t, func(s *Server) { s.demo = &Demo{ConfigDir: "/tmp/kman-demo-4821"} })
	d.upstream("openai")
	bot := d.key("support-bot", "openai", `{}`)
	job := d.key("report-job", "openai", `{}`)
	d.called(bot.Key.ID, "openai-python/1", 2*time.Hour)
	d.called(job.Key.ID, "report-job/2", 3*time.Hour)
	d.fire(bot.Key.ID, "new_country", store.SeverityHigh, 20*time.Hour, newCountry("NL"))
	d.fire(job.Key.ID, "new_client", store.SeverityMedium, 3*time.Hour, store.Evidence{Country: "US", ASN: 64500, ASOrg: "Example Cloud Inc", Client: "curl/8", Observed: "new client curl/8", Baseline: "report-job/2 (16 requests)"})
	decoy := d.canary("decoy-env", "the .env file of the billing-service repository")
	d.useCanary(decoy.Canary.ID, store.Evidence{Country: "NL", ASN: 64510, ASOrg: "Example Hosting BV", Client: "curl/8"})
	b.signIn(d)
	b.open(d, path)
	return d
}

func init() {
	at("demo-first-screen", func(b *browser) { theDemo(b, "/ui/") })
	at("demo-incident", func(b *browser) { theDemo(b, "/ui/incidents/3") })
}

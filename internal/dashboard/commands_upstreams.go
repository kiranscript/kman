package dashboard

// The kman commands of the upstream pages, beside those in commands.go.

import (
	"strconv"

	"github.com/kiranscript/kman/internal/admin"
)

// cmdAddUpstreamWith adds the upstream a form describes, without a credential:
// that is a step of its own. Only what the request sets is part of it.
func cmdAddUpstreamWith(r admin.AddUpstreamRequest) []string {
	words := []string{"kman", "upstream", "add", r.Name}
	if r.Preset != "" {
		words = append(words, "--preset", r.Preset)
	}
	if r.Host != nil {
		words = append(words, "--host", *r.Host)
	}
	if r.Port != nil {
		words = append(words, "--port", strconv.Itoa(*r.Port))
	}
	if r.TLS != nil {
		if *r.TLS {
			words = append(words, "--tls")
		} else {
			words = append(words, "--no-tls")
		}
	}
	if r.Paths != nil {
		for _, rule := range *r.Paths {
			words = append(words, "--path", rule)
		}
	}
	if r.SDKBasePath != nil {
		words = append(words, "--sdk-base-path", *r.SDKBasePath)
	}
	return append(words, "--no-credential")
}

// cmdAddCredential asks for the secret: it is never part of a command.
func cmdAddCredential(name, upstream string) []string {
	return []string{"kman", "credential", "add", name, "--upstream", upstream}
}

func cmdListUpstreams() []string { return []string{"kman", "upstream", "list"} }

func cmdShowUpstream(name string) []string { return []string{"kman", "upstream", "show", name} }

func cmdSyncUpstream(name string) []string { return []string{"kman", "upstream", "sync", name} }

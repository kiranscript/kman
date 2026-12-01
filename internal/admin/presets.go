package admin

import (
	"context"
	"net"
	"slices"
	"strconv"

	"github.com/kiranscript/kman/internal/registry"
)

// Preset is a built-in template for a well-known provider, as AddUpstream would
// copy it.
type Preset struct {
	Name    string   `json:"name" doc:"What AddUpstream's preset names."`
	Title   string   `json:"title" doc:"The provider's name, for people."`
	Version int      `json:"version"`
	Profile string   `json:"profile" doc:"openai, anthropic or generic."`
	BaseURL string   `json:"base_url" doc:"The provider's own base URL: the scheme, host, port and sdk_base_path an upstream copied from it starts with."`
	Host    string   `json:"host"`
	Port    int      `json:"port"`
	TLS     bool     `json:"tls"`
	Paths   []string `json:"path_allowlist" doc:"The rules a request must match, as METHOD /path."`
	Auth    Auth     `json:"auth"`
	SDKEnv  string   `json:"sdk_env,omitempty" doc:"The variable an SDK for this provider reads its key from."`
	// SDKBasePath is the part of BaseURL after the port.
	SDKBasePath string `json:"sdk_base_path,omitempty" doc:"Appended to kman's proxy URL to make an SDK's base URL."`
}

// PresetList is every preset this kman holds, the best known first.
type PresetList struct {
	Presets []Preset `json:"presets"`
}

// ListPresets returns the presets AddUpstream can copy. They are part of the
// binary: nothing is read from the store.
func (s *Service) ListPresets(context.Context) (PresetList, error) {
	out := PresetList{Presets: make([]Preset, 0, len(s.presets))}
	for _, p := range s.presets {
		out.Presets = append(out.Presets, Preset{Name: p.Name, Title: p.Title, Version: p.Version, Profile: p.Spec.Profile,
			BaseURL: providerURL(p.Spec), Host: p.Spec.Host, Port: p.Spec.Port, TLS: p.Spec.TLS, Paths: slices.Clone(p.Spec.Paths),
			Auth: Auth(p.Spec.Auth), SDKEnv: p.Spec.SDKEnv, SDKBasePath: p.Spec.SDKBasePath})
	}
	return out, nil
}

// providerURL is the base URL of the provider spec reaches, with the port only
// when it is not its scheme's own.
func providerURL(spec registry.Spec) string {
	scheme, usual := "http", 80
	if spec.TLS {
		scheme, usual = "https", 443
	}
	host := spec.Host
	switch {
	case spec.Port != usual:
		host = net.JoinHostPort(host, strconv.Itoa(spec.Port))
	case net.ParseIP(host) != nil && net.ParseIP(host).To4() == nil:
		host = "[" + host + "]"
	}
	return scheme + "://" + host + spec.SDKBasePath
}

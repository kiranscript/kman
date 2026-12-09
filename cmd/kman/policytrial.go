package main

import (
	"time"

	"github.com/kiranscript/kman/internal/gateway"
	"github.com/kiranscript/kman/internal/meter"
	"github.com/kiranscript/kman/internal/policy"
	"github.com/kiranscript/kman/internal/pricing"
	"github.com/kiranscript/kman/internal/registry"
)

// tryPolicy is what the proxy would answer a key's requests under a policy, as
// admin previews a change: admin may not import the proxy. It reads the
// upstream the proxy holds now and the price table it prices by.
func tryPolicy(reg *registry.Registry, prices *pricing.Prices, now func() time.Time) func(upstreamID string, version int, stored string) func(method, path, model string) string {
	return func(upstreamID string, version int, stored string) func(method, path, model string) string {
		upstream, ok := reg.Snapshot().Upstream(upstreamID)
		if !ok {
			return func(string, string, string) string { return "" }
		}
		compiled, _ := policy.Compile(version, stored) // one that cannot be read allows nothing, as in the proxy
		route := registry.Route{Key: &registry.Key{Policy: stored, PolicyVersion: version, Compiled: compiled}, Upstream: upstream}
		trialMeter := meter.New(meter.Options{Prices: prices}) // the trial's own: nothing is spent
		return func(method, path, model string) string {
			return gateway.WouldRefuse(route, trialMeter, now(), method, path, model)
		}
	}
}

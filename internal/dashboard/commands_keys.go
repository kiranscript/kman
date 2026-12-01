package dashboard

// The kman commands of the key pages, beside those in commands.go.

// cmdCreateKey creates the key a form describes. Only what the form set is
// part of it.
func cmdCreateKey(k newKey) []string {
	words := []string{"kman", "key", "create"}
	if k.name != "" {
		words = append(words, k.name)
	}
	words = append(words, "--upstream", k.upstream)
	if k.credential != "" {
		words = append(words, "--credential", k.credential)
	}
	if k.ttl != "" {
		words = append(words, "--ttl", k.ttl)
	}
	if k.note != "" {
		words = append(words, "--note", k.note)
	}
	for _, tag := range k.tags {
		words = append(words, "--tag", tag)
	}
	return words
}

// cmdAddUpstream connects a provider. It asks for the provider's key: a secret
// is never part of a command.
func cmdAddUpstream() []string {
	return []string{"kman", "upstream", "add", "openai", "--preset", "openai"}
}

func cmdShowKey(key string) []string      { return []string{"kman", "key", "show", key} }
func cmdKeyPlaces(key string) []string    { return []string{"kman", "key", "places", key} }
func cmdKeyCallers(key string) []string   { return []string{"kman", "key", "callers", key} }
func cmdKeyRotations(key string) []string { return []string{"kman", "key", "rotations", key} }
func cmdIncidentsOf(key string) []string  { return []string{"kman", "incidents", "--key", key} }
func cmdKnownSources(key string) []string {
	return []string{"kman", "known-source", "list", "--key", key}
}
func cmdShowCanary(id string) []string { return []string{"kman", "canary", "show", id} }

// cmdExtendKey gives a key a new expiry, 30 days from now.
func cmdExtendKey(key string) []string { return []string{"kman", "key", "update", key, "--ttl", "30d"} }

// cmdListKeys is the list the key pages show.
func cmdListKeys() []string { return []string{"kman", "key", "list"} }

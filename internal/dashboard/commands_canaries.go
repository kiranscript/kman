package dashboard

// The kman commands of canaries and known sources, beside those in commands.go.

import "strconv"

// A newCanary is a canary to be made, as the form of its creation says. A field
// left empty is left to kman.
type newCanary struct {
	name, planted, format, variable, baseURL string
	tags, ignore                             []string
}

// cmdCreateCanary makes the canary a form describes. Only what the form set is
// part of it.
func cmdCreateCanary(c newCanary) []string {
	words := []string{"kman", "canary", "create"}
	if c.name != "" {
		words = append(words, c.name)
	}
	words = append(words, "--planted", c.planted)
	if c.format != "" {
		words = append(words, "--format", c.format)
	}
	if c.variable != "" {
		words = append(words, "--var", c.variable)
	}
	if c.baseURL != "" {
		words = append(words, "--base-url", c.baseURL)
	}
	for _, tag := range c.tags {
		words = append(words, "--tag", tag)
	}
	for _, address := range c.ignore {
		words = append(words, "--ignore", address)
	}
	return words
}

func cmdListCanaries() []string { return []string{"kman", "canary", "list"} }

// cmdAddKnownSource says a place is legitimate, for the key with id key or, with
// "", for every key.
func cmdAddKnownSource(kind, value, label, key string) []string {
	words := []string{"kman", "known-source", "add", kind, value, "--label", label}
	if key != "" {
		words = append(words, "--key", key)
	}
	return words
}

func cmdRemoveKnownSource(id int64) []string {
	return []string{"kman", "known-source", "rm", strconv.FormatInt(id, 10)}
}

func cmdListKnownSources() []string { return []string{"kman", "known-source", "list"} }

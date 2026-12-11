package dashboard

// The commands of the alert channel pages (commands.go says why each is shown).

// cmdAddChannel adds an alert channel. The operator names it; the command asks
// for the address, which is never part of it.
func cmdAddChannel() []string {
	return []string{"kman", "channel", "add", "<name>", "--kind", "slack"}
}

func cmdAddChannelWith(f *channelForm) []string {
	words := []string{"kman", "channel", "add", f.name, "--kind", f.kind}
	if f.minSeverity != "medium" {
		words = append(words, "--min-severity", f.minSeverity)
	}
	if !f.warnings {
		words = append(words, "--lifecycle-alerts=false")
	}
	return words
}

func cmdListChannels() []string { return []string{"kman", "channel", "list"} }

func cmdTestChannel(name string) []string { return []string{"kman", "channel", "test", name} }

func cmdRemoveChannel(name string) []string { return []string{"kman", "channel", "rm", name} }

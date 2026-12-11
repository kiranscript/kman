package admin

// maxLabelPlanted bounds where a canary was planted when it stands in for a
// name, in characters: it heads a page and fills a table's column.
const maxLabelPlanted = 60

// KeyLabel is what a virtual key or canary is called wherever a person is shown
// one: its name; for a canary with none, where it was planted, shortened; else
// its key id. planted is empty for any key but a canary. It is for display only:
// a command takes the name or the key id. The name and the place are the
// operator's text, which each surface escapes or cleans for itself.
func KeyLabel(name, planted, id string) string {
	switch {
	case name != "":
		return name
	case planted == "":
		return id
	}
	if r := []rune(planted); len(r) > maxLabelPlanted {
		return string(r[:maxLabelPlanted]) + "…"
	}
	return planted
}

// Label is what the canary is called (KeyLabel).
func (c Canary) Label() string { return KeyLabel(c.Name, c.Planted, c.ID) }

// KeyLabel is what the incident's key is called.
func (i Incident) KeyLabel() string { return KeyLabel(i.KeyName, i.Planted, i.KeyID) }

// KeyLabel is what the event's key is called, empty for an event with no key.
func (e Event) KeyLabel() string { return KeyLabel(e.KeyName, e.Planted, e.KeyID) }

// NameAfterCanary is what follows the word canary in a sentence that names one:
// its name, or, for one with none, where it was planted.
func NameAfterCanary(name, planted, id string) string {
	if name != "" || planted == "" {
		return KeyLabel(name, planted, id)
	}
	return "planted at " + KeyLabel(name, planted, id)
}

package dashboard

// An empty says why there is nothing to show and what to do about it.
type empty struct {
	icon    iconName
	title   string
	text    string
	command []string
}

// A failure says what went wrong and what to do next.
type failure struct {
	title, happened, next string
	command               []string
	retry                 string // the pane to load again
	home                  bool   // offer the way home
}

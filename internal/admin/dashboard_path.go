package admin

import (
	"regexp"
	"slices"
	"strings"
)

var dashboardPath = regexp.MustCompile(`^/ui/[A-Za-z0-9._/-]{0,200}$`)

// ValidDashboardPath reports whether next can be used as a return path and
// printed as an unquoted argument to kman dashboard.
func ValidDashboardPath(next string) bool {
	if !dashboardPath.MatchString(next) || strings.Contains(next, "//") {
		return false
	}
	parts := strings.Split(next, "/")
	return !slices.Contains(parts, ".") && !slices.Contains(parts, "..")
}

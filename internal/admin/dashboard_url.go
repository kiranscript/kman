package admin

import "strconv"

// DefaultPort is the port of an HTTP or HTTPS origin that names none.
func DefaultPort(scheme string) string {
	if scheme == "https" {
		return "443"
	}
	return "80"
}

// ValidPort reports whether port is a TCP port other than 0, written without
// leading zeros.
func ValidPort(port string) bool {
	n, err := strconv.ParseUint(port, 10, 16)
	return err == nil && n != 0 && strconv.FormatUint(n, 10) == port
}

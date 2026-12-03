package main

import (
	"bufio"
	"errors"
	"io"
	"net"
	"os"
	"strings"
	"testing"
	"time"
)

// The v0.3.0 review, finding L-3 (#170): the admin and dashboard listener gave
// a request body no deadline, so a connection that sent a head and then stopped
// was held for ever, with no credential needed for the sign-in form. The
// proxy's body has its own bounds, in the gateway.
func TestAStalledRequestBodyIsClosedOnTheAdminAndDashboardListener(t *testing.T) {
	const deadline = 400 * time.Millisecond
	was := adminReadTimeout
	adminReadTimeout = deadline
	t.Cleanup(func() { adminReadTimeout = was })
	s, _, _ := testSys(t, nil)
	sv := serveHome(t, s, "", nil)
	host := strings.TrimPrefix(sv.admin, "http://")

	for _, path := range []string{"/ui/login", "/admin/v1/keys"} {
		t.Run(path, func(t *testing.T) {
			c, err := net.Dial("tcp", host)
			if err != nil {
				t.Fatal(err)
			}
			defer c.Close()
			// A head that promises 4000 bytes, and 12 of them.
			c.Write([]byte("POST " + path + " HTTP/1.1\r\nHost: " + host + "\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: 4000\r\n\r\ntoken=abcdef"))
			start := time.Now()
			c.SetReadDeadline(start.Add(10 * deadline))
			_, err = bufio.NewReader(c).WriteTo(discard{}) // until the server closes it
			if errors.Is(err, os.ErrDeadlineExceeded) {
				t.Fatalf("still open %v after the head, with a body that stopped", time.Since(start))
			}
			if took := time.Since(start); took > 5*deadline {
				t.Errorf("closed after %v, want about %v", took, deadline)
			}
		})
	}
}

type discard struct{}

func (discard) Write(b []byte) (int, error) { return len(b), nil }

// A deadline for a request must not end the live streams, which are requests
// that never end: `kman events --follow` and the dashboard's page updates.
func TestAnAdminEventStreamOutlastsTheReadDeadline(t *testing.T) {
	const deadline = 400 * time.Millisecond
	was := adminReadTimeout
	adminReadTimeout = deadline
	t.Cleanup(func() { adminReadTimeout = was })
	s, _, _ := testSys(t, nil)
	sv := serveHome(t, s, "", nil)
	host := strings.TrimPrefix(sv.admin, "http://")

	c, err := net.Dial("tcp", host)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	c.Write([]byte("GET /admin/v1/events/stream HTTP/1.1\r\nHost: " + host + "\r\nAuthorization: Bearer " + sv.token + "\r\n\r\n"))
	r := bufio.NewReader(c)
	c.SetReadDeadline(time.Now().Add(5 * time.Second))
	for line := ""; !strings.Contains(line, "kman event stream"); {
		if line, err = r.ReadString('\n'); err != nil {
			t.Fatalf("the stream did not open: %v", err)
		}
	}
	c.SetReadDeadline(time.Now().Add(100 * time.Millisecond))
	io.Copy(io.Discard, r) // the rest of the first chunk, up to a pause
	// Nothing more is said for 15 s. Open means the read blocks until its deadline.
	c.SetReadDeadline(time.Now().Add(4 * deadline))
	if _, err := r.ReadByte(); !errors.Is(err, os.ErrDeadlineExceeded) {
		t.Fatalf("the stream was ended after its deadline: %v", err)
	}
}

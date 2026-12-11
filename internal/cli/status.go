package cli

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/kiranscript/kman/internal/admin"
)

// statusTimeout bounds how long the status summary waits for the server, which
// may not be running.
const statusTimeout = 3 * time.Second

// stage is where an install stands, and the command that moves it on.
type stage struct {
	where string
	next  string
	notes []string
	// page is the dashboard page to open from here, empty when this server
	// serves no dashboard or has not answered.
	page string
	// pageAction says what the next step does on page.
	pageAction string
	// ready says nothing is missing before an app can use kman.
	ready bool
}

// StatusOptions is what plain kman was asked for besides the summary.
type StatusOptions struct {
	// Footer is a line to end the summary with.
	Footer string
	// NoOpen shows the summary and leaves the dashboard closed.
	NoOpen bool
}

// Status prints the status summary (plain kman): where the install stands, the
// next command, how old this binary is, and how old the price table is, the
// running server's or else this binary's (SPEC §12). It reports a stage rather than judges it, so it exits 0.
//
// At a terminal, with a dashboard to go to, it then opens it as kman dashboard
// does (ADR 0019). A script gets the summary alone: it must never make a
// sign-in link.
func Status(ctx context.Context, env Env, opts StatusOptions) int {
	c := &call{env: env, name: "status", configDir: env.ConfigDir}
	asked, cancel := context.WithTimeout(ctx, statusTimeout)
	defer cancel()
	st, cl := c.stage(asked)
	fmt.Fprintln(env.Stdout, st.where)
	fmt.Fprintf(env.Stdout, "Next: %s\n", st.next)
	for _, n := range st.notes {
		fmt.Fprintln(env.Stdout, n)
	}
	printBinaryAge(c)
	if cl != nil {
		printUpdate(asked, c, cl)
	}
	printPrices(asked, c, cl)
	if opts.Footer != "" {
		fmt.Fprintln(env.Stdout, opts.Footer)
	}
	if env.Interactive && !opts.NoOpen && st.page != "" {
		openFromSummary(ctx, env, st.page)
	}
	return ExitOK
}

// openFromSummary does what kman dashboard --next page does. A failure is said
// and does not fail the summary.
func openFromSummary(ctx context.Context, env Env, page string) {
	// Its own time: a slow server may have used up the summary's.
	ctx, cancel := context.WithTimeout(ctx, statusTimeout)
	defer cancel()
	fmt.Fprintln(env.Stdout, "\nSigning you in to the dashboard (kman --no-open skips this):")
	c := &call{env: env, name: "dashboard", args: []string{"--next", page}}
	if err := cmdWebDashboard(ctx, c); err != nil {
		fmt.Fprintf(env.Stderr, "kman: could not open the dashboard: %v. Try kman dashboard.\n", err)
	}
}

// printPrices says how old the running server's price table is, or else this
// binary's.
func printPrices(ctx context.Context, c *call, cl *client) {
	var prices admin.PriceDataStatus
	var err error = errNoServer
	if cl != nil {
		prices, err = cl.PriceDataStatus(ctx)
	}
	if err != nil {
		if c.env.LocalPriceData == nil {
			return
		}
		prices = c.env.LocalPriceData()
	}
	printPriceData(c, prices)
}

// printBinaryAge says when this binary was built. A binary with no stamped date
// says so, rather than saying nothing.
func printBinaryAge(c *call) {
	if c.env.BinaryAge != nil {
		if built, days, ok := c.env.BinaryAge(); ok {
			unit := "days"
			if days == 1 {
				unit = "day"
			}
			fmt.Fprintf(c.env.Stdout, "This kman binary was built %s, %d %s old.\n", built.UTC().Format(time.DateOnly), days, unit)
			return
		}
	}
	fmt.Fprintln(c.env.Stdout, "This kman binary carries no build date, so its age is unknown.")
}

// printUpdate says so when the running server's opt-in update check has found a
// newer release. It says nothing when the check is off or finds none: the summary
// never reaches for the network, and neither does asking the server.
func printUpdate(ctx context.Context, c *call, cl *client) {
	u, err := cl.UpdateStatus(ctx)
	if err != nil || !u.Available {
		return
	}
	fmt.Fprintf(c.env.Stdout, "A newer kman is available: %s (you have %s). %s\n", u.Latest, u.Current, u.URL)
}

var errNoServer = errors.New("no server")

// stage works out where the install stands. The client is nil unless the
// server answered it.
func (c *call) stage(ctx context.Context) (stage, *client) {
	l, err := c.loginOrNone()
	if err != nil {
		return stage{where: err.Error(), next: "kman login --admin-url <url>"}, nil
	}
	if l.token == "" && c.notInitialised() {
		return stage{where: fmt.Sprintf("kman is not initialised: there is no install in %s.", c.configDir), next: "kman init"}, nil
	}
	cl, err := newClient(l.url, l.token)
	if err != nil {
		return stage{where: err.Error(), next: "kman login --admin-url <url>"}, nil
	}
	who, err := cl.Whoami(ctx)
	if err != nil {
		var ae *admin.Error
		if errors.As(err, &ae) && ae.Code == admin.CodeUnauthorized {
			where := fmt.Sprintf("kman is running at %s, but this CLI has no admin token.", l.url)
			if l.token != "" {
				where = fmt.Sprintf("kman is running at %s, but it refuses the token from %s.", l.url, l.tokenFrom)
			}
			return stage{where: where, next: "kman login --admin-url " + l.url}, nil
		}
		return stage{where: fmt.Sprintf("kman is not running: nothing answers at %s.", l.url), next: "kman serve"}, nil
	}
	upstreams, err := cl.ListUpstreams(ctx)
	if err != nil {
		return stage{where: fmt.Sprintf("kman at %s did not answer: %v.", l.url, err), next: "kman serve"}, nil
	}
	keys, err := cl.ListKeys(ctx, admin.KeyQuery{})
	if err != nil {
		return stage{where: fmt.Sprintf("kman at %s did not answer: %v.", l.url, err), next: "kman serve"}, nil
	}
	st := runningStage(upstreams.Upstreams, keys.Keys)
	if st.ready {
		// A key can be watched, and with no channel nobody would hear of it.
		if channels, err := cl.ListChannels(ctx); err == nil && len(channels.Channels) == 0 {
			st.where += "\nNo alert channel: kman will not tell you about a leak."
			st.next = "kman channel add ops --kind slack"
			st.page, st.pageAction = "/ui/alerts/new", "Add an alert channel there"
		}
	}
	if who.DashboardServed {
		st = st.inDashboard()
	} else {
		st.page = ""
	}
	// An incident to answer comes before the next step of setting up.
	if lead, ok := openIncidentStage(ctx, cl, who.DashboardServed); ok {
		st = lead
	}
	for _, u := range upstreams.Upstreams {
		if u.UpdateAvailable {
			st.notes = append(st.notes, fmt.Sprintf("A newer preset is available for upstream %s: kman upstream sync %s", u.Name, u.Name))
		}
	}
	return st, cl
}

// inDashboard takes the next step in the dashboard, with the terminal's
// command for it underneath.
func (s stage) inDashboard() stage {
	s.notes = append([]string{"  " + s.pageAction + ", or in the terminal: " + s.next}, s.notes...)
	s.next = dashboardCommand(s.page)
	return s
}

// dashboardCommand is the command that opens a page of the dashboard.
func dashboardCommand(page string) string {
	if page == dashboardHome {
		return "kman dashboard"
	}
	return "kman dashboard --next " + page
}

// dashboardHome is where kman dashboard goes unless told otherwise.
const dashboardHome = "/ui/"

// runningStage is the stage of an install whose server answers.
func runningStage(upstreams []admin.Upstream, keys []admin.Key) stage {
	if len(upstreams) == 0 {
		return stage{where: "kman is running, with no upstream.", next: "kman upstream add openai --preset openai",
			page: "/ui/upstreams/new", pageAction: "Add an upstream there"}
	}
	withCredential := ""
	for _, u := range upstreams {
		if len(u.Credentials) > 0 {
			withCredential = u.Name
			break
		}
	}
	if withCredential == "" {
		u := upstreams[0]
		return stage{where: "kman is running, but no upstream has a credential.",
			next: "kman credential add <name> --upstream " + u.Name,
			page: "/ui/upstreams/new/" + u.ID, pageAction: "Give " + u.Name + " its credential there"}
	}
	usable := 0
	for _, k := range keys {
		if keyState(k) == admin.KeyActive {
			usable++
		}
	}
	if usable == 0 {
		return stage{where: "kman is running, with no key that works.", next: "kman key create my-app --upstream " + withCredential,
			page: "/ui/keys/new", pageAction: "Create a key there"}
	}
	return stage{where: fmt.Sprintf("kman is ready: %s on %s.", count(usable, "working key"), count(len(upstreams), "upstream")),
		next: "kman key list", page: dashboardHome, pageAction: "Watch your keys there", ready: true}
}

// count is n and a noun, plural if it needs to be.
func count(n int, noun string) string {
	if n == 1 {
		return "1 " + noun
	}
	return fmt.Sprintf("%d %ss", n, noun)
}

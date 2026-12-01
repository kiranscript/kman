package dashboard

import (
	"log/slog"
	"sync"
	"time"
)

// failureWindow is the least time between two log lines about refused pastes.
const failureWindow = time.Minute

// pasteFailures counts refused pastes into at most one log line a window: the
// first is logged at once, and those that follow when the window ends.
type pasteFailures struct {
	mu     sync.Mutex
	log    *slog.Logger
	count  int         // refused and not yet logged
	window *time.Timer // nil when the next failure may be logged at once
}

func (f *pasteFailures) add() {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.count++
	if f.window == nil {
		f.report()
		f.window = time.AfterFunc(failureWindow, f.endWindow)
	}
}

func (f *pasteFailures) endWindow() {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.window == nil {
		return // flushed while the timer fired
	}
	if f.count == 0 {
		f.window = nil
		return
	}
	f.report()
	f.window.Reset(failureWindow)
}

// flush logs what is uncounted without waiting for the window to end.
func (f *pasteFailures) flush() {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.window != nil {
		f.window.Stop()
		f.window = nil
	}
	if f.count > 0 {
		f.report()
	}
}

// report is called with mu held.
func (f *pasteFailures) report() {
	f.log.Warn("dashboard sign-in refused", "route", loginPath, "failed_attempts", f.count)
	f.count = 0
}

package admin

import "context"

// WatchChanges returns a channel that receives a value after the install may
// have changed: an incident, a key, an audit entry or anything else kman keeps,
// whether a command changed it or kman itself did. It says only that something
// changed, so a watcher reads again to learn what; signals not yet taken are
// joined into one. Watching ends with ctx.
func (s *Service) WatchChanges(ctx context.Context) (<-chan struct{}, error) {
	if _, err := caller(ctx); err != nil {
		return nil, err
	}
	return s.store.Watch(ctx), nil
}

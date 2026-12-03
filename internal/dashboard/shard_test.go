package dashboard

import (
	"fmt"
	"hash/fnv"
	"strconv"
	"strings"
	"testing"
)

// The browser gate takes about 18 minutes in one job, nearly all of it
// in the page-state walks (accessibility, screenshots, hostile data), where
// each state is a subtest with a browser of its own. CI runs it as several
// jobs: KMAN_BROWSER_SHARD=i/n has a job run only the browser tests whose
// name hashes to i, so every test runs in exactly one job, a new one included,
// and nothing lists them.
const shardEnv = "KMAN_BROWSER_SHARD"

// inShard says whether the test named name belongs to the shard spec names:
// every test when spec is empty, else those whose name hashes to i of n.
func inShard(spec, name string) (bool, error) {
	if spec == "" {
		return true, nil
	}
	is, ns, ok := strings.Cut(spec, "/")
	i, ierr := strconv.Atoi(is)
	n, nerr := strconv.Atoi(ns)
	if !ok || ierr != nil || nerr != nil || n < 1 || i < 0 || i >= n {
		return false, fmt.Errorf("%s=%q: want i/n, with 0 <= i < n", shardEnv, spec)
	}
	h := fnv.New32a()
	h.Write([]byte(name))
	return int(h.Sum32()%uint32(n)) == i, nil
}

func TestEachTestIsInExactlyOneShard(t *testing.T) {
	names := []string{"TestDashboardAccessibility/key-refused", "TestDashboardScreenshots/feed", "TestA", "TestB/x/y"}
	for _, n := range []int{1, 2, 4, 7} {
		for _, name := range names {
			in := 0
			for i := range n {
				mine, err := inShard(fmt.Sprintf("%d/%d", i, n), name)
				if err != nil {
					t.Fatal(err)
				}
				if mine {
					in++
				}
			}
			if in != 1 {
				t.Errorf("%s is in %d of %d shards", name, in, n)
			}
		}
	}
	if mine, err := inShard("", "TestA"); !mine || err != nil {
		t.Errorf("no shard: %v %v, want every test", mine, err)
	}
	for _, bad := range []string{"1", "4/4", "-1/4", "0/0", "a/4", "1/b", "1/4/2"} {
		if _, err := inShard(bad, "TestA"); err == nil {
			t.Errorf("%s=%q is accepted", shardEnv, bad)
		}
	}
}

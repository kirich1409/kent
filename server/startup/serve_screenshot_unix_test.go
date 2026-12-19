//go:build unix

package startup

import (
	"os"
	"syscall"
	"testing"

	sessionpb "core/shared/protoapi/gen/kent/api/session"
)

func assertScreenshotFileIdentity(t *testing.T, path string, identity *sessionpb.ScreenshotFileIdentity) {
	t.Helper()
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		t.Fatalf("unexpected file metadata type %T", info.Sys())
	}
	check := func(name string, pair *sessionpb.ScreenshotIdentityWordPair, expected uint64) {
		t.Helper()
		if pair == nil || uint64(pair.GetHigh())<<32|uint64(pair.GetLow()) != expected {
			t.Fatalf("private socket proof %s = %v, want %d", name, pair, expected)
		}
	}
	check("device", identity.GetDevice(), uint64(stat.Dev))
	check("inode", identity.GetInode(), uint64(stat.Ino))
}

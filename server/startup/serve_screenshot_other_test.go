//go:build !unix

package startup

import (
	"testing"

	sessionpb "core/shared/protoapi/gen/kent/api/session"
)

func assertScreenshotFileIdentity(t *testing.T, _ string, _ *sessionpb.ScreenshotFileIdentity) {
	t.Helper()
	t.Fatal("local file identity requires a Unix listener")
}

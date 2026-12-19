//go:build darwin || linux

package transport

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

func TestSessionScreenshotRejectsFIFOWithoutWriter(t *testing.T) {
	fixture, _, conn := openScreenshotGateway(t)
	fifo := filepath.Join(fixture.appCore.Config().WorkspaceRoot, "pipe.png")
	if err := syscall.Mkfifo(fifo, 0600); err != nil {
		t.Fatal(err)
	}
	// If a regression blocked open until the RPC deadline, release the reader
	// before the Gateway fixture is torn down.
	t.Cleanup(func() {
		if writer, err := os.OpenFile(fifo, os.O_WRONLY|syscall.O_NONBLOCK, 0); err == nil {
			_ = writer.Close()
		}
	})
	assertScreenshotNonRegularRefusal(t, resolveScreenshotOriginal(t, conn, fixture.ownSessionID, fifo))
}

package transport

import (
	"bytes"
	"errors"
	"image"
	"image/color"
	"image/png"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"core/internal/testharness/requestfixture"
	"core/shared/protoapi"
	connectionpb "core/shared/protoapi/gen/kent/api/connection"
	sessionpb "core/shared/protoapi/gen/kent/api/session"

	"golang.org/x/net/websocket"
	"google.golang.org/protobuf/reflect/protoreflect"
)

func TestSessionScreenshotOriginalThroughGateway(t *testing.T) {
	fixture := newRoutePolicyFixture(t)
	server := newScreenshotHTTPTestServer(t, fixture.gateway)
	conn := attachScreenshotProject(t, server, fixture.bindingA.ProjectID)

	imagePath := filepath.Join(fixture.appCore.Config().WorkspaceRoot, "revision ó.png")
	original := screenshotPNG(t)
	if err := os.WriteFile(imagePath, original, 0600); err != nil {
		t.Fatal(err)
	}
	result := resolveScreenshotOriginal(t, conn, fixture.ownSessionID, imagePath)
	source := result.GetSuccess().GetBodySource()
	if source == nil {
		t.Fatalf("expected source for an existing PNG in the attached Session; got %v", result.GetError().GetScreenshotFailure().GetKind())
	}
	relative, err := url.ParseRequestURI(source.GetUrl())
	if err != nil || relative.IsAbs() || relative.Host != "" || relative.Path != ScreenshotBodyPath {
		t.Fatal("expected a relative screenshot body URL on the current server")
	}
	response, err := server.Client().Get(server.URL + relative.RequestURI())
	if err != nil {
		t.Fatal("fetch screenshot body")
	}
	defer func() { _ = response.Body.Close() }()
	body, err := io.ReadAll(io.LimitReader(response.Body, int64(len(original))+1))
	if err != nil || response.StatusCode != http.StatusOK || response.ContentLength != int64(len(original)) ||
		response.Header.Get("Content-Type") != "image/png" || !bytes.Equal(body, original) {
		t.Fatalf("original reply: status=%d length=%d bytes=%d read=%v",
			response.StatusCode, response.ContentLength, len(body), err)
	}
}

func TestSessionScreenshotResolveRejectsSessionOutsideAttachedProject(t *testing.T) {
	fixture := newRoutePolicyFixture(t)
	server := newScreenshotHTTPTestServer(t, fixture.gateway)
	conn := attachScreenshotProject(t, server, fixture.bindingA.ProjectID)
	result := resolveScreenshotOriginal(t, conn, fixture.foreignSessionID, filepath.Join(fixture.workspaceB, "foreign.png"))
	if got := result.GetError().GetScreenshotFailure().GetKind(); got != sessionpb.ScreenshotFailureKind_SCREENSHOT_FAILURE_KIND_ACCESS_DENIED {
		t.Fatalf("expected access_denied for a Session outside the attached Project; got %v (code=%q)",
			got, result.GetError().GetCode())
	}
}

func TestSessionScreenshotBodyRejectsHead(t *testing.T) {
	fixture := newRoutePolicyFixture(t)
	server := newScreenshotHTTPTestServer(t, fixture.gateway)
	response, err := server.Client().Head(server.URL + ScreenshotBodyPath)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = response.Body.Close() }()
	if response.StatusCode != http.StatusMethodNotAllowed || response.Header.Get("Allow") != http.MethodGet {
		t.Fatalf("HEAD: status=%d, allowed=%q", response.StatusCode, response.Header.Get("Allow"))
	}
}

func TestSessionScreenshotProofTransport(t *testing.T) {
	fixture := newRoutePolicyFixture(t)
	server := newScreenshotHTTPTestServer(t, fixture.gateway)
	conn := dialScreenshotRPC(t, "tcp", screenshotHTTPAddress(t, server), ScreenshotProofSubprotocol)
	got := screenshotProofFailure(t, conn)
	if got != sessionpb.ScreenshotFailureKind_SCREENSHOT_FAILURE_KIND_NOT_LOCAL {
		t.Fatalf("expected not_local from TCP with the proof subprotocol; got %v", got)
	}
}

func TestSessionScreenshotProofRejectsUnknownCapabilityOnUnix(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Kent has no Unix listener on Windows")
	}
	fixture := newRoutePolicyFixture(t)
	dir, err := os.MkdirTemp("", "kent-s-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	socket := filepath.Join(dir, "rpc.sock")
	var config net.ListenConfig
	listener, err := config.Listen(t.Context(), "unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	mux.Handle("GET /rpc", fixture.gateway.Handler())
	server := &http.Server{Handler: mux, ConnContext: ScreenshotLocalConnContext}
	finished := make(chan error, 1)
	go func() { finished <- server.Serve(listener) }()
	t.Cleanup(func() {
		_ = server.Close()
		if err := <-finished; !errors.Is(err, http.ErrServerClosed) {
			t.Errorf("Unix HTTP listener: %v", err)
		}
	})
	conn := dialScreenshotRPC(t, "unix", socket, ScreenshotProofSubprotocol)
	got := screenshotProofFailure(t, conn)
	if got != sessionpb.ScreenshotFailureKind_SCREENSHOT_FAILURE_KIND_ACCESS_DENIED {
		t.Fatalf("expected access_denied from Unix proof with unknown capability; got %v", got)
	}
}

func screenshotProofFailure(t *testing.T, conn *websocket.Conn) sessionpb.ScreenshotFailureKind {
	t.Helper()
	handshakeGateway(t, conn)
	var result sessionpb.VerifyScreenshotLocalAccessResult
	callGatewayDescriptor(t, conn, "screenshot-proof", screenshotReadMethod("VerifyScreenshotLocalAccess"),
		&sessionpb.VerifyScreenshotLocalAccessRequest{Capability: "opaque-test-value"}, &result)
	return result.GetError().GetScreenshotFailure().GetKind()
}

func newScreenshotHTTPTestServer(t *testing.T, gateway *Gateway) *httptest.Server {
	t.Helper()
	mux := http.NewServeMux()
	mux.Handle("GET /rpc", gateway.Handler())
	mux.Handle(ScreenshotBodyPath, gateway.ScreenshotHandler())
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)
	return server
}

func screenshotReadMethod(name protoreflect.Name) protoreflect.MethodDescriptor {
	return sessionpb.File_kent_api_session_session_proto.Services().ByName("ReadService").Methods().ByName(name)
}

func screenshotPNG(t *testing.T) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 17, 7))
	img.Set(16, 6, color.RGBA{R: 220, G: 70, B: 80, A: 255})
	var encoded bytes.Buffer
	if err := png.Encode(&encoded, img); err != nil {
		t.Fatal(err)
	}
	return encoded.Bytes()
}

func screenshotHTTPAddress(t *testing.T, server *httptest.Server) string {
	t.Helper()
	base, err := url.Parse(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	return base.Host
}

func attachScreenshotProject(t *testing.T, server *httptest.Server, projectID string) *websocket.Conn {
	t.Helper()
	conn := dialScreenshotRPC(t, "tcp", screenshotHTTPAddress(t, server))
	handshakeGateway(t, conn)
	attached := attachGatewayProject(t, conn, "screenshot-project", &connectionpb.AttachProjectRequest{
		ProjectId: projectID,
	})
	if attached.GetSuccess() == nil {
		t.Fatalf("attach Project: %v", attached.GetError())
	}
	return conn
}

func resolveScreenshotOriginal(t *testing.T, conn *websocket.Conn, sessionID, path string) *sessionpb.ScreenshotSourceResult {
	t.Helper()
	result := &sessionpb.ScreenshotSourceResult{}
	callGatewayDescriptor(t, conn, "screenshot-original", screenshotReadMethod("ResolveScreenshotSource"), &sessionpb.ScreenshotSourceRequest{
		SessionId: protoapi.SessionSelectorToProto(requestfixture.SessionID(t, sessionID)),
		Path:      path,
		Kind:      sessionpb.ScreenshotSourceKind_SCREENSHOT_SOURCE_KIND_ORIGINAL,
	}, result)
	return result
}

func dialScreenshotRPC(t *testing.T, network, address string, protocols ...string) *websocket.Conn {
	t.Helper()
	dialer := net.Dialer{Timeout: 5 * time.Second}
	raw, err := dialer.DialContext(t.Context(), network, address)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = raw.Close() })
	if err := raw.SetDeadline(time.Now().Add(10 * time.Second)); err != nil {
		t.Fatal(err)
	}
	config, err := websocket.NewConfig("ws://localhost/rpc", "http://localhost")
	if err != nil {
		t.Fatal(err)
	}
	config.Protocol = protocols
	conn, err := websocket.NewClient(config, raw)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	if len(protocols) == 1 && (len(config.Protocol) != 1 || config.Protocol[0] != protocols[0]) {
		t.Fatalf("negotiated protocols = %v", config.Protocol)
	}
	return conn
}

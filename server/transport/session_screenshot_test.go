package transport

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"image"
	"image/color"
	"image/png"
	"io"
	"math/rand/v2"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"core/internal/testharness/requestfixture"
	"core/server/metadata"
	"core/shared/protoapi"
	connectionpb "core/shared/protoapi/gen/kent/api/connection"
	projectpb "core/shared/protoapi/gen/kent/api/project"
	sessionpb "core/shared/protoapi/gen/kent/api/session"

	"golang.org/x/net/websocket"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"
)

func TestSessionScreenshotOriginalThroughGateway(t *testing.T) {
	fixture := newRoutePolicyFixture(t)
	assertScreenshotWorkspace(t, fixture)
	server := newScreenshotHTTPTestServer(t, fixture.gateway)
	conn := attachScreenshotProject(t, server, fixture.bindingA.ProjectID, fixture.bindingA.WorkspaceID)

	imagePath := filepath.Join(fixture.appCore.Config().WorkspaceRoot, "revision ó.png")
	original := screenshotPNG(t)
	putScreenshot(t, imagePath, original)
	result := resolveScreenshotOriginal(t, conn, fixture.ownSessionID, imagePath)
	response := fetchScreenshot(t, server, requireScreenshotBodySource(t, result))
	defer func() { _ = response.Body.Close() }()
	assertScreenshotHeaders(t, response)
	body, err := io.ReadAll(io.LimitReader(response.Body, int64(len(original))+1))
	if err != nil || response.ContentLength != int64(len(original)) ||
		response.Header.Get("Content-Type") != "image/png" || !bytes.Equal(body, original) {
		t.Fatalf("original reply: status=%d length=%d bytes=%d read=%v",
			response.StatusCode, response.ContentLength, len(body), err)
	}
}

func TestSessionScreenshotLargeThumbnailAndOriginal(t *testing.T) {
	fixture := newRoutePolicyFixture(t)
	assertScreenshotWorkspace(t, fixture)
	server := newScreenshotHTTPTestServer(t, fixture.gateway)
	conn := attachScreenshotProject(t, server, fixture.bindingA.ProjectID, fixture.bindingA.WorkspaceID)

	filePath := filepath.Join(fixture.appCore.Config().WorkspaceRoot, "6K report.png")
	const width, height = 6144, 3456
	length, digest := writeScreenshotNoisePNG(t, filePath, width, height)
	if length <= 20<<20 {
		t.Fatalf("6K input is only %d bytes; expected >20 MiB", length)
	}

	t.Run("thumbnail", func(t *testing.T) {
		result := resolveScreenshot(t, conn, fixture.ownSessionID, filePath, sessionpb.ScreenshotSourceKind_SCREENSHOT_SOURCE_KIND_THUMBNAIL)
		source := requireScreenshotBodySource(t, result)
		response := fetchScreenshot(t, server, source)
		defer func() { _ = response.Body.Close() }()
		assertScreenshotHeaders(t, response)
		const budget = 256 << 10
		body, err := io.ReadAll(io.LimitReader(response.Body, budget+1))
		if err != nil || len(body) > budget || int64(len(body)) != response.ContentLength {
			t.Fatalf("thumbnail body: bytes=%d expected length=%d read=%v", len(body), response.ContentLength, err)
		}
		config, _, err := image.DecodeConfig(bytes.NewReader(body))
		if err != nil || config.Width <= 0 || config.Height <= 0 || config.Width > 960 || config.Height > 960 {
			t.Fatalf("thumbnail dimensions: %dx%d (decode error=%v)", config.Width, config.Height, err)
		}
		aspectDelta := config.Width*height - config.Height*width
		if aspectDelta < -width || aspectDelta > width {
			t.Fatalf("thumbnail %dx%d does not preserve the aspect ratio of %dx%d", config.Width, config.Height, width, height)
		}
	})
	t.Run("original", func(t *testing.T) {
		source := requireScreenshotBodySource(t, resolveScreenshotOriginal(t, conn, fixture.ownSessionID, filePath))
		response := fetchScreenshot(t, server, source)
		defer func() { _ = response.Body.Close() }()
		assertScreenshotHeaders(t, response)
		if response.ContentLength != length || response.Header.Get("Content-Type") != "image/png" {
			t.Fatalf("expected PNG of length %d, got %q with length %d", length,
				response.Header.Get("Content-Type"), response.ContentLength)
		}
		hash := sha256.New()
		count, err := io.Copy(hash, io.LimitReader(response.Body, length+1))
		if err != nil || count != length || !bytes.Equal(hash.Sum(nil), digest) {
			t.Fatalf("original body: bytes=%d digest=%x read=%v", count, hash.Sum(nil), err)
		}
	})
}

func TestSessionScreenshotFileAccess(t *testing.T) {
	fixture := newRoutePolicyFixture(t)
	assertScreenshotWorkspace(t, fixture)
	server := newScreenshotHTTPTestServer(t, fixture.gateway)
	conn := attachScreenshotProject(t, server, fixture.bindingA.ProjectID, fixture.bindingA.WorkspaceID)
	root := fixture.appCore.Config().WorkspaceRoot
	existingOutside := filepath.Join(fixture.workspaceB, "outside.png")
	putScreenshot(t, existingOutside, screenshotPNG(t))
	corrupt := filepath.Join(root, "broken.png")
	putScreenshot(t, corrupt, []byte("no image data"))
	disguised := filepath.Join(root, "png-content.jpg")
	putScreenshot(t, disguised, screenshotPNG(t))
	directory := filepath.Join(root, "directory.png")
	if err := os.Mkdir(directory, 0700); err != nil {
		t.Fatal(err)
	}

	for _, test := range []struct {
		name string
		path string
		kind sessionpb.ScreenshotFailureKind
	}{
		{"missing inside root", filepath.Join(root, "missing.png"), sessionpb.ScreenshotFailureKind_SCREENSHOT_FAILURE_KIND_FILE_MISSING},
		{"existing outside root", existingOutside, sessionpb.ScreenshotFailureKind_SCREENSHOT_FAILURE_KIND_ACCESS_DENIED},
		{"missing outside root", filepath.Join(fixture.workspaceB, "missing.png"), sessionpb.ScreenshotFailureKind_SCREENSHOT_FAILURE_KIND_ACCESS_DENIED},
		{"corrupt file", corrupt, sessionpb.ScreenshotFailureKind_SCREENSHOT_FAILURE_KIND_UNSUPPORTED_IMAGE},
		{"wrong extension", disguised, sessionpb.ScreenshotFailureKind_SCREENSHOT_FAILURE_KIND_UNSUPPORTED_IMAGE},
	} {
		t.Run(test.name, func(t *testing.T) {
			result := resolveScreenshotOriginal(t, conn, fixture.ownSessionID, test.path)
			if got := result.GetError().GetScreenshotFailure().GetKind(); got != test.kind {
				t.Fatalf("resolve original: got %v, want %v", got, test.kind)
			}
		})
	}
	t.Run("directory cannot be shared as an original", func(t *testing.T) {
		result := resolveScreenshotOriginal(t, conn, fixture.ownSessionID, directory)
		switch got := result.GetError().GetScreenshotFailure().GetKind(); got {
		case sessionpb.ScreenshotFailureKind_SCREENSHOT_FAILURE_KIND_UNSUPPORTED_IMAGE,
			sessionpb.ScreenshotFailureKind_SCREENSHOT_FAILURE_KIND_ACCESS_DENIED:
		default:
			t.Fatalf("resolve directory: got %v, want a file or access refusal", got)
		}
	})
}

func TestSessionScreenshotPathBoundary(t *testing.T) {
	fixture := newRoutePolicyFixture(t)
	assertScreenshotWorkspace(t, fixture)
	server := newScreenshotHTTPTestServer(t, fixture.gateway)
	conn := attachScreenshotProject(t, server, fixture.bindingA.ProjectID, fixture.bindingA.WorkspaceID)
	root := fixture.appCore.Config().WorkspaceRoot
	inside := filepath.Join(root, "screenshot.png")
	putScreenshot(t, inside, screenshotPNG(t))

	if runtime.GOOS == "windows" {
		for _, path := range []string{
			`\\localhost\share\screenshot.png`,
			`\\?\` + inside,
			inside + `:hidden.png`,
		} {
			result := resolveScreenshotOriginal(t, conn, fixture.ownSessionID, path)
			if got := result.GetError().GetScreenshotFailure().GetKind(); got != sessionpb.ScreenshotFailureKind_SCREENSHOT_FAILURE_KIND_ACCESS_DENIED {
				t.Errorf("Resolve disallowed Windows path %q: got %v, want access denied", path, got)
			}
		}
		return // The regular local drive path is exercised by OriginalThroughGateway.
	}

	link := filepath.Join(root, "alias.png")
	if err := os.Symlink(filepath.Base(inside), link); err != nil {
		t.Fatal(err)
	}
	outside := filepath.Join(fixture.workspaceB, "outside.png")
	putScreenshot(t, outside, screenshotPNG(t))
	externalLinks := map[string]string{
		"outside.png":         outside,
		"missing-outside.png": filepath.Join(fixture.workspaceB, "missing.png"),
	}
	for name, target := range externalLinks {
		linkPath := filepath.Join(root, name)
		if err := os.Symlink(target, linkPath); err != nil {
			t.Fatal(err)
		}
		result := resolveScreenshotOriginal(t, conn, fixture.ownSessionID, linkPath)
		if got := result.GetError().GetScreenshotFailure().GetKind(); got != sessionpb.ScreenshotFailureKind_SCREENSHOT_FAILURE_KIND_ACCESS_DENIED {
			t.Errorf("Resolve %s: got %v, want access denied", name, got)
		}
	}
	source := requireScreenshotBodySource(t, resolveScreenshotOriginal(t, conn, fixture.ownSessionID, link))
	response := fetchScreenshot(t, server, source)
	defer func() { _ = response.Body.Close() }()
	assertScreenshotHeaders(t, response)
}

func TestSessionScreenshotWorkspaceUnlink(t *testing.T) {
	fixture := newRoutePolicyFixture(t)
	store := fixture.appCore.MetadataStore()
	projectID := fixture.bindingA.ProjectID
	workspace, err := store.AttachWorkspaceToProject(t.Context(), projectID, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := store.UpdateSessionExecutionTarget(t.Context(), metadata.SessionExecutionTargetUpdate{
		SessionID: fixture.ownSessionID,
		Workspace: &metadata.SessionExecutionTargetUpdateWorkspace{ID: workspace.WorkspaceID},
	}); err != nil {
		t.Fatal(err)
	}
	filePath := filepath.Join(workspace.CanonicalRoot, "retained report.png")
	original := screenshotPNG(t)
	putScreenshot(t, filePath, original)
	server := newScreenshotHTTPTestServer(t, fixture.gateway)
	conn := attachScreenshotProject(t, server, projectID, fixture.bindingA.WorkspaceID)
	sources := map[sessionpb.ScreenshotSourceKind]*sessionpb.ScreenshotBodySource{}
	kinds := []sessionpb.ScreenshotSourceKind{
		sessionpb.ScreenshotSourceKind_SCREENSHOT_SOURCE_KIND_THUMBNAIL,
		sessionpb.ScreenshotSourceKind_SCREENSHOT_SOURCE_KIND_ORIGINAL,
		sessionpb.ScreenshotSourceKind_SCREENSHOT_SOURCE_KIND_COPY,
	}
	for _, kind := range kinds {
		t.Run("bound/"+kind.String(), func(t *testing.T) {
			source := requireScreenshotBodySource(t, resolveScreenshot(t, conn, fixture.ownSessionID, filePath, kind))
			response := fetchScreenshot(t, server, source)
			defer func() { _ = response.Body.Close() }()
			assertScreenshotHeaders(t, response)
			sources[kind] = source
		})
	}

	unlink := projectpb.File_kent_api_project_project_proto.Services().ByName("ProjectCatalogService").Methods().ByName("UnlinkWorkspace")
	var unlinked projectpb.UnlinkWorkspaceResult
	callGatewayDescriptor(t, conn, "unlink-workspace", unlink, &projectpb.UnlinkWorkspaceRequest{
		ProjectId: projectID,
		Workspace: &projectpb.ProjectWorkspaceSelector{
			Selector: &projectpb.ProjectWorkspaceSelector_WorkspaceId{WorkspaceId: workspace.WorkspaceID},
		},
	}, &unlinked)
	if success := unlinked.GetSuccess(); success == nil || success.GetWorkspaceId() != workspace.WorkspaceID ||
		len(success.GetBlockers()) != 0 {
		t.Fatalf("unlink workspace through Gateway: %v", &unlinked)
	}
	if belongs, err := store.SessionBelongsToProject(t.Context(), fixture.ownSessionID, projectID); err != nil || !belongs {
		t.Fatalf("retained Session membership: belongs=%v, err=%v", belongs, err)
	}
	if onDisk, err := os.ReadFile(filePath); err != nil || !bytes.Equal(onDisk, original) {
		t.Fatalf("expected the original file to be retained: %v", err)
	}

	for _, kind := range kinds {
		t.Run("unlinked/"+kind.String(), func(t *testing.T) {
			result := resolveScreenshot(t, conn, fixture.ownSessionID, filePath, kind)
			got := result.GetError().GetScreenshotFailure().GetKind()
			if got != sessionpb.ScreenshotFailureKind_SCREENSHOT_FAILURE_KIND_ROOT_UNAVAILABLE {
				t.Errorf("Resolve after unlink: got %v, want root unavailable", got)
			}
			if source := sources[kind]; source != nil {
				assertScreenshotBodyFailure(t, fetchScreenshot(t, server, source), http.StatusConflict,
					sessionpb.ScreenshotFailureKind_SCREENSHOT_FAILURE_KIND_ROOT_UNAVAILABLE)
			}
		})
	}
}

func assertScreenshotBodyFailure(t *testing.T, response *http.Response, status int, kind sessionpb.ScreenshotFailureKind) {
	t.Helper()
	defer func() { _ = response.Body.Close() }()
	if response.StatusCode != status || response.Header.Get("Content-Type") != "application/protobuf" {
		t.Fatalf("screenshot refusal: status=%d type=%q", response.StatusCode, response.Header.Get("Content-Type"))
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, 4<<10))
	if err != nil {
		t.Fatal(err)
	}
	var failure sessionpb.ScreenshotFailure
	if err := proto.Unmarshal(body, &failure); err != nil || failure.GetKind() != kind {
		t.Fatalf("screenshot refusal: kind=%v decode=%v", failure.GetKind(), err)
	}
}

func assertScreenshotWorkspace(t *testing.T, fixture routePolicyFixture) {
	t.Helper()
	target, err := fixture.appCore.MetadataStore().ResolveOptionalSessionExecutionTarget(t.Context(), fixture.ownSessionID)
	if err != nil {
		t.Fatal(err)
	}
	if target.GetWorkspaceId() != fixture.bindingA.WorkspaceID {
		t.Fatalf("test Session workspace = %q, want %q", target.GetWorkspaceId(), fixture.bindingA.WorkspaceID)
	}
}

func putScreenshot(t *testing.T, path string, body []byte) {
	t.Helper()
	if err := os.WriteFile(path, body, 0600); err != nil {
		t.Fatal(err)
	}
}

func writeScreenshotNoisePNG(t *testing.T, path string, width, height int) (int64, []byte) {
	t.Helper()
	screenshot := image.NewRGBA(image.Rect(0, 0, width, height))
	rng := rand.New(rand.NewPCG(50, 8027))
	for i := 0; i < len(screenshot.Pix); i += 4 {
		binary.LittleEndian.PutUint32(screenshot.Pix[i:], rng.Uint32()|0xff000000)
	}
	file, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	hash := sha256.New()
	encoder := png.Encoder{CompressionLevel: png.BestSpeed}
	encodeErr := encoder.Encode(io.MultiWriter(file, hash), screenshot)
	closeErr := file.Close()
	if err := errors.Join(encodeErr, closeErr); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	return info.Size(), hash.Sum(nil)
}

func requireScreenshotBodySource(t *testing.T, result *sessionpb.ScreenshotSourceResult) *sessionpb.ScreenshotBodySource {
	t.Helper()
	source := result.GetSuccess().GetBodySource()
	if source == nil {
		t.Fatalf("expected source for an existing PNG in the attached Session; got %v", result.GetError().GetScreenshotFailure().GetKind())
	}
	return source
}

func fetchScreenshot(t *testing.T, server *httptest.Server, source *sessionpb.ScreenshotBodySource) *http.Response {
	t.Helper()
	relative, err := url.ParseRequestURI(source.GetUrl())
	if err != nil || relative.IsAbs() || relative.Host != "" || relative.Path != ScreenshotBodyPath {
		t.Fatal("expected a relative screenshot body URL on the current server")
	}
	response, err := server.Client().Get(server.URL + relative.RequestURI())
	if err != nil {
		t.Fatal("fetch screenshot body")
	}
	return response
}

func assertScreenshotHeaders(t *testing.T, response *http.Response) {
	t.Helper()
	if response.StatusCode != http.StatusOK || response.Header.Get("Cache-Control") != "no-store" ||
		response.Header.Get("X-Content-Type-Options") != "nosniff" || response.ContentLength <= 0 {
		t.Fatalf("screenshot HTTP reply: status=%d length=%d cache-control=%q content-type-options=%q",
			response.StatusCode, response.ContentLength, response.Header.Get("Cache-Control"), response.Header.Get("X-Content-Type-Options"))
	}
}

func TestSessionScreenshotResolveRejectsSessionOutsideAttachedProject(t *testing.T) {
	fixture := newRoutePolicyFixture(t)
	server := newScreenshotHTTPTestServer(t, fixture.gateway)
	conn := attachScreenshotProject(t, server, fixture.bindingA.ProjectID, fixture.bindingA.WorkspaceID)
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
	conn := requestfixture.DialBinary(t, "tcp", screenshotHTTPAddress(t, server), ScreenshotProofSubprotocol)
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
	conn := requestfixture.DialBinary(t, "unix", socket, ScreenshotProofSubprotocol)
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

func attachScreenshotProject(t *testing.T, server *httptest.Server, projectID, workspaceID string) *websocket.Conn {
	t.Helper()
	conn := requestfixture.DialBinary(t, "tcp", screenshotHTTPAddress(t, server))
	handshakeGateway(t, conn)
	attached := attachGatewayProject(t, conn, "screenshot-project", &connectionpb.AttachProjectRequest{
		ProjectId: projectID,
		Workspace: &connectionpb.AttachProjectRequest_WorkspaceId{WorkspaceId: workspaceID},
	})
	if attached.GetSuccess() == nil {
		t.Fatalf("attach Project: %v", attached.GetError())
	}
	return conn
}

func resolveScreenshotOriginal(t *testing.T, conn *websocket.Conn, sessionID, path string) *sessionpb.ScreenshotSourceResult {
	t.Helper()
	return resolveScreenshot(t, conn, sessionID, path, sessionpb.ScreenshotSourceKind_SCREENSHOT_SOURCE_KIND_ORIGINAL)
}

func resolveScreenshot(t *testing.T, conn *websocket.Conn, sessionID, path string, kind sessionpb.ScreenshotSourceKind) *sessionpb.ScreenshotSourceResult {
	t.Helper()
	result := &sessionpb.ScreenshotSourceResult{}
	callGatewayDescriptor(t, conn, "screenshot-source", screenshotReadMethod("ResolveScreenshotSource"), &sessionpb.ScreenshotSourceRequest{
		SessionId: protoapi.SessionSelectorToProto(requestfixture.SessionID(t, sessionID)),
		Path:      path,
		Kind:      kind,
	}, result)
	return result
}

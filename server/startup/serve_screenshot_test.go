package startup

import (
	"image"
	"image/color"
	"image/png"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"testing"

	"core/internal/testharness/requestfixture"
	session "core/server/sessionstore"
	"core/server/transport"
	"core/shared/config"
	connectionpb "core/shared/protoapi/gen/kent/api/connection"
	projectpb "core/shared/protoapi/gen/kent/api/project"
	sessionpb "core/shared/protoapi/gen/kent/api/session"
	"core/shared/protocol"
	"core/shared/sessioncontract"

	"golang.org/x/net/websocket"
)

func TestSessionScreenshotProofUsesTheListeningGateway(t *testing.T) {
	first := newServeWorkspace(t)
	request := Request{WorkspaceRoot: first, WorkspaceRootExplicit: true}
	server := startServeTestServer(t, request)
	cfg := loadServeTestConfig(t, request)
	store := server.MetadataStore()
	project, err := store.RegisterWorkspaceBinding(t.Context(), first)
	if err != nil {
		t.Fatal(err)
	}
	secondary, err := store.AttachWorkspaceToProject(t.Context(), project.ProjectID, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	created, err := session.Create(
		filepath.Join(cfg.PersistenceRoot, "projects", project.ProjectID, "sessions"),
		"image", secondary.CanonicalRoot, sessioncontract.SessionCategoryMain, store.AuthoritativeSessionStoreOptions()...,
	)
	if err != nil {
		t.Fatal(err)
	}
	if err := created.EnsureDurable(); err != nil {
		t.Fatal(err)
	}
	sessionID := created.Meta().SessionID
	path := filepath.Join(secondary.CanonicalRoot, "local revision.png")
	file, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	pixels := image.NewRGBA(image.Rect(0, 0, 2, 1))
	pixels.SetRGBA(1, 0, color.RGBA{R: 111, A: 255})
	if err := png.Encode(file, pixels); err != nil {
		_ = file.Close()
		t.Fatal(err)
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
	socket, hasUnix, err := config.ServerLocalRPCSocketPath(cfg.PersistenceRoot)
	if err != nil {
		t.Fatal(err)
	}

	startServingTestServer(t, server, cfg)
	response := requireServeResponse(t, http.DefaultClient, config.ServerHTTPBaseURL(cfg)+protocol.HealthPath, http.StatusOK)
	_ = response.Body.Close()
	tcp := net.JoinHostPort(cfg.Settings.ServerHost, strconv.Itoa(cfg.Settings.ServerPort))
	ordinary := requestfixture.DialBinary(t, "tcp", tcp)
	serverScreenshotHandshake(t, ordinary)
	connectionService := connectionpb.File_kent_api_connection_connection_proto.Services().ByName("ConnectionService")
	var attached connectionpb.AttachProjectResult
	requestfixture.CallDescriptor(t, ordinary, "project", connectionService.Methods().ByName("AttachProject"),
		&connectionpb.AttachProjectRequest{
			ProjectId: project.ProjectID,
			Workspace: &connectionpb.AttachProjectRequest_WorkspaceId{WorkspaceId: project.WorkspaceID},
		}, &attached)
	if attached.GetSuccess() == nil {
		t.Fatalf("attach Project: %v", attached.GetError())
	}
	read := sessionpb.File_kent_api_session_session_proto.Services().ByName("ReadService").Methods()
	var resolved sessionpb.ScreenshotSourceResult
	requestfixture.CallDescriptor(t, ordinary, "resolve-probe", read.ByName("ResolveScreenshotSource"),
		&sessionpb.ScreenshotSourceRequest{
			SessionId: requestfixture.Selector(t, sessionID),
			Path:      path,
			Kind:      sessionpb.ScreenshotSourceKind_SCREENSHOT_SOURCE_KIND_LOCAL_ACCESS,
		}, &resolved)
	if !hasUnix {
		if resolved.GetSuccess().GetUnavailable() == nil {
			t.Fatalf("expected unavailable without a Unix listener, got %v", resolved.GetError().GetScreenshotFailure().GetKind())
		}
		return
	}
	probe := resolved.GetSuccess().GetProbe()
	if probe == nil {
		t.Fatalf("expected probe for the actual listening socket, got %v", resolved.GetError().GetScreenshotFailure().GetKind())
	}
	if probe.GetSocketPath() != socket {
		t.Fatal("proof probe does not address the production Unix socket")
	}
	verify := func(network, address string) *sessionpb.VerifyScreenshotLocalAccessResult {
		t.Helper()
		conn := requestfixture.DialBinary(t, network, address, transport.ScreenshotProofSubprotocol)
		serverScreenshotHandshake(t, conn)
		var verified sessionpb.VerifyScreenshotLocalAccessResult
		requestfixture.CallDescriptor(t, conn, "verify-probe", read.ByName("VerifyScreenshotLocalAccess"),
			&sessionpb.VerifyScreenshotLocalAccessRequest{Capability: probe.GetCapability()}, &verified)
		return &verified
	}
	if got := verify("tcp", tcp).GetError().GetScreenshotFailure().GetKind(); got != sessionpb.ScreenshotFailureKind_SCREENSHOT_FAILURE_KIND_NOT_LOCAL {
		t.Fatalf("TCP proof error = %v, want not local", got)
	}
	if identity := verify("unix", socket).GetSuccess().GetFileIdentity(); identity.GetDevice() == nil || identity.GetInode() == nil {
		t.Fatal("private socket proof did not return the file identity")
	}

	unlink := projectpb.File_kent_api_project_project_proto.Services().ByName("ProjectCatalogService").Methods().ByName("UnlinkWorkspace")
	var unlinked projectpb.UnlinkWorkspaceResult
	requestfixture.CallDescriptor(t, ordinary, "unlink-workspace", unlink, &projectpb.UnlinkWorkspaceRequest{
		ProjectId: project.ProjectID,
		Workspace: &projectpb.ProjectWorkspaceSelector{
			Selector: &projectpb.ProjectWorkspaceSelector_WorkspaceId{WorkspaceId: secondary.WorkspaceID},
		},
	}, &unlinked)
	if success := unlinked.GetSuccess(); success.GetWorkspaceId() != secondary.WorkspaceID || len(success.GetBlockers()) != 0 {
		t.Fatalf("unlink workspace through Gateway: %v", &unlinked)
	}
	if got := verify("unix", socket).GetError().GetScreenshotFailure().GetKind(); got != sessionpb.ScreenshotFailureKind_SCREENSHOT_FAILURE_KIND_ROOT_UNAVAILABLE {
		t.Fatalf("old probe after unlink: got %v, want root unavailable", got)
	}
}

func serverScreenshotHandshake(t *testing.T, conn *websocket.Conn) {
	t.Helper()
	method := connectionpb.File_kent_api_connection_connection_proto.Services().ByName("ConnectionService").Methods().ByName("Handshake")
	var result connectionpb.HandshakeResult
	requestfixture.CallDescriptor(t, conn, "handshake", method, &connectionpb.HandshakeRequest{ProtocolVersion: protocol.Version}, &result)
	if result.GetSuccess() == nil {
		t.Fatalf("handshake refused: %v", result.GetError())
	}
}

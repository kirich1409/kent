package startup

import (
	"image"
	"image/color"
	"image/png"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"testing"

	"core/internal/testharness/requestfixture"
	session "core/server/sessionstore"
	"core/server/transport"
	"core/shared/config"
	"core/shared/protoapi"
	connectionpb "core/shared/protoapi/gen/kent/api/connection"
	projectpb "core/shared/protoapi/gen/kent/api/project"
	sessionpb "core/shared/protoapi/gen/kent/api/session"
	sharedpb "core/shared/protoapi/gen/kent/api/shared"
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

	releaseServeTestPortForConfig(cfg)
	tcp := net.JoinHostPort(cfg.Settings.ServerHost, strconv.Itoa(cfg.Settings.ServerPort))
	connectionService := connectionpb.File_kent_api_connection_connection_proto.Services().ByName("ConnectionService")
	attach := &connectionpb.AttachProjectRequest{
		ProjectId: project.ProjectID,
		Workspace: &connectionpb.AttachProjectRequest_WorkspaceId{WorkspaceId: project.WorkspaceID},
	}
	read := sessionpb.File_kent_api_session_session_proto.Services().ByName("ReadService").Methods()
	start := func(t *testing.T) (*websocket.Conn, func()) {
		t.Helper()
		rpc, err := server.startRPC()
		if err != nil {
			t.Fatal(err)
		}
		stop := sync.OnceFunc(func() {
			rpc.shutdown()
			rpc.wait()
		})
		t.Cleanup(stop)
		ordinary := requestfixture.DialBinary(t, "tcp", tcp)
		requestfixture.Handshake(t, ordinary)
		var attached connectionpb.AttachProjectResult
		requestfixture.CallDescriptor(t, ordinary, "project", connectionService.Methods().ByName("AttachProject"), attach, &attached)
		if attached.GetSuccess() == nil {
			t.Fatalf("attach Project: %v", attached.GetError())
		}
		return ordinary, stop
	}
	resolve := func(t *testing.T, ordinary *websocket.Conn) *sessionpb.ScreenshotLocalProbe {
		t.Helper()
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
			return nil
		}
		probe := resolved.GetSuccess().GetProbe()
		if probe == nil || probe.GetSocketPath() != socket {
			t.Fatalf("expected probe for the actual listening socket, got %v", resolved.GetError().GetScreenshotFailure().GetKind())
		}
		return probe
	}
	verify := func(t *testing.T, network, address string, probe *sessionpb.ScreenshotLocalProbe) *sessionpb.VerifyScreenshotLocalAccessResult {
		t.Helper()
		conn := requestfixture.DialBinary(t, network, address, transport.ScreenshotProofSubprotocol)
		requestfixture.Handshake(t, conn)
		var verified sessionpb.VerifyScreenshotLocalAccessResult
		requestfixture.CallDescriptor(t, conn, "verify-probe", read.ByName("VerifyScreenshotLocalAccess"),
			&sessionpb.VerifyScreenshotLocalAccessRequest{Capability: probe.GetCapability()}, &verified)
		return &verified
	}
	issuer, stop := start(t)
	t.Run("issuer", func(t *testing.T) {
		if hasUnix {
			t.Run("wrong protocol", func(t *testing.T) {
				conn := requestfixture.DialBinary(t, "unix", socket, transport.ScreenshotProofSubprotocol)
				result := requestfixture.HandshakeVersion(t, conn, "1")
				if got := result.GetError().GetProtocolVersionMismatch().GetRequiredProtocolVersion(); got != protocol.Version {
					t.Fatalf("proof Handshake required version = %q, want %q", got, protocol.Version)
				}
			})
			t.Run("unrelated operation", func(t *testing.T) {
				conn := requestfixture.DialBinary(t, "unix", socket, transport.ScreenshotProofSubprotocol)
				requestfixture.Handshake(t, conn)
				requestfixture.SendDescriptor(t, conn, "project", connectionService.Methods().ByName("AttachProject"), attach)
				var frame []byte
				if err := websocket.Message.Receive(conn, &frame); err != nil {
					t.Fatal(err)
				}
				envelope, err := protoapi.DecodeEnvelope(frame)
				if err != nil {
					t.Fatal(err)
				}
				failure := envelope.GetTransportFailure()
				if failure.GetCorrelation() != "project" || failure.GetCode() != sharedpb.TransportFailureCode_TRANSPORT_FAILURE_CODE_UNKNOWN_OPERATION {
					t.Fatalf("AttachProject over proof connection: %v", failure)
				}
			})
		}
		t.Run("issue proof", func(t *testing.T) {
			probe := resolve(t, issuer)
			if hasUnix {
				assertScreenshotFileIdentity(t, path, verify(t, "unix", socket, probe).GetSuccess().GetFileIdentity())
			}
		})
	})
	if !hasUnix {
		return
	}
	t.Run("replacement", func(t *testing.T) {
		previous := resolve(t, issuer)
		// Restart the listeners over the same Core, Session, file and signing authority.
		stop()
		ordinary, _ := start(t)
		if got := verify(t, "unix", socket, previous).GetError().GetScreenshotFailure().GetKind(); got != sessionpb.ScreenshotFailureKind_SCREENSHOT_FAILURE_KIND_ACCESS_DENIED {
			t.Errorf("previous Gateway proof error = %v, want access denied", got)
		}
		probe := resolve(t, ordinary)
		if got := verify(t, "tcp", tcp, probe).GetError().GetScreenshotFailure().GetKind(); got != sessionpb.ScreenshotFailureKind_SCREENSHOT_FAILURE_KIND_NOT_LOCAL {
			t.Fatalf("TCP proof error = %v, want not local", got)
		}
		assertScreenshotFileIdentity(t, path, verify(t, "unix", socket, probe).GetSuccess().GetFileIdentity())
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
		if got := verify(t, "unix", socket, probe).GetError().GetScreenshotFailure().GetKind(); got != sessionpb.ScreenshotFailureKind_SCREENSHOT_FAILURE_KIND_ROOT_UNAVAILABLE {
			t.Fatalf("old probe after unlink: got %v, want root unavailable", got)
		}
	})
}

package startup

import (
	"bytes"
	"image"
	"image/color"
	"image/png"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"testing"
	"time"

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
	pixels := image.NewRGBA(image.Rect(0, 0, 2, 1))
	pixels.SetRGBA(1, 0, color.RGBA{R: 111, A: 255})
	var original bytes.Buffer
	if err := png.Encode(&original, pixels); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, original.Bytes(), 0o600); err != nil {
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
	connect := func(t *testing.T) *websocket.Conn {
		t.Helper()
		ordinary := requestfixture.DialBinary(t, "tcp", tcp)
		requestfixture.Handshake(t, ordinary)
		var attached connectionpb.AttachProjectResult
		requestfixture.CallDescriptor(t, ordinary, "project", connectionService.Methods().ByName("AttachProject"), attach, &attached)
		if attached.GetSuccess() == nil {
			t.Fatalf("attach Project: %v", attached.GetError())
		}
		return ordinary
	}
	start := func(t *testing.T) func() {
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
		return stop
	}
	resolve := func(t *testing.T, ordinary *websocket.Conn, kind sessionpb.ScreenshotSourceKind) *sessionpb.ScreenshotSourceSuccess {
		t.Helper()
		var resolved sessionpb.ScreenshotSourceResult
		requestfixture.CallDescriptor(t, ordinary, "resolve-probe", read.ByName("ResolveScreenshotSource"),
			&sessionpb.ScreenshotSourceRequest{
				SessionId: requestfixture.Selector(t, sessionID),
				Path:      path,
				Kind:      kind,
			}, &resolved)
		if resolved.GetSuccess() == nil {
			t.Fatalf("Resolve %v for existing PNG in attached Session: code=%q kind=%v",
				kind, resolved.GetError().GetCode(), resolved.GetError().GetScreenshotFailure().GetKind())
		}
		return resolved.GetSuccess()
	}
	probeFrom := func(t *testing.T, ordinary *websocket.Conn) *sessionpb.ScreenshotLocalProbe {
		t.Helper()
		resolved := resolve(t, ordinary, sessionpb.ScreenshotSourceKind_SCREENSHOT_SOURCE_KIND_LOCAL_ACCESS)
		if !hasUnix {
			if resolved.GetUnavailable() == nil {
				t.Fatal("expected unavailable without a Unix listener")
			}
			return nil
		}
		probe := resolved.GetProbe()
		if probe == nil || probe.GetSocketPath() != socket {
			t.Fatal("expected probe for the actual listening socket")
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
	t.Run("expiration", func(t *testing.T) {
		start(t)
		client := &http.Client{Timeout: 5 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		}}
		defer client.CloseIdleConnections()
		kinds := []sessionpb.ScreenshotSourceKind{
			sessionpb.ScreenshotSourceKind_SCREENSHOT_SOURCE_KIND_THUMBNAIL,
			sessionpb.ScreenshotSourceKind_SCREENSHOT_SOURCE_KIND_ORIGINAL,
			sessionpb.ScreenshotSourceKind_SCREENSHOT_SOURCE_KIND_COPY,
		}
		fetch := func(t *testing.T, source *sessionpb.ScreenshotBodySource) *http.Response {
			t.Helper()
			return requestfixture.FetchScreenshot(t, client, "http://"+tcp, transport.ScreenshotBodyPath, source)
		}
		sources := make(map[sessionpb.ScreenshotSourceKind]*sessionpb.ScreenshotBodySource)
		var probe *sessionpb.ScreenshotLocalProbe
		var lastIssued time.Time
		issueAndRead := func(t *testing.T) {
			t.Helper()
			ordinary := connect(t)
			for _, kind := range kinds {
				t.Run(kind.String(), func(t *testing.T) {
					source := resolve(t, ordinary, kind).GetBodySource()
					if source == nil {
						t.Fatal("Resolve did not return a body source")
					}
					sources[kind] = source
					lastIssued = time.Now()
					response := fetch(t, source)
					defer func() { _ = response.Body.Close() }()
					if response.StatusCode != http.StatusOK {
						t.Fatalf("GET with fresh grant: status=%d", response.StatusCode)
					}
					body, err := io.ReadAll(io.LimitReader(response.Body, (256<<10)+1))
					if err != nil {
						t.Fatal(err)
					}
					if kind == sessionpb.ScreenshotSourceKind_SCREENSHOT_SOURCE_KIND_THUMBNAIL {
						if _, _, err := image.Decode(bytes.NewReader(body)); err != nil {
							t.Fatalf("decode thumbnail: %v", err)
						}
					} else if !bytes.Equal(body, original.Bytes()) {
						t.Fatal("GET did not return the original PNG bytes")
					}
					t.Logf("GET status=%d elapsed=%v", response.StatusCode, time.Since(lastIssued))
				})
			}
			if hasUnix {
				t.Run("UDS", func(t *testing.T) {
					probe = probeFrom(t, ordinary)
					lastIssued = time.Now()
					result := verify(t, "unix", socket, probe)
					assertScreenshotFileIdentity(t, path, result.GetSuccess().GetFileIdentity())
					t.Logf("UDS verified file identity elapsed=%v", time.Since(lastIssued))
				})
			}
		}
		if !t.Run("fresh", issueAndRead) {
			return
		}
		time.Sleep(time.Until(lastIssued.Add(32 * time.Second)))
		t.Run("expired", func(t *testing.T) {
			const denied = sessionpb.ScreenshotFailureKind_SCREENSHOT_FAILURE_KIND_ACCESS_DENIED
			for _, kind := range kinds {
				t.Run(kind.String(), func(t *testing.T) {
					requestfixture.AssertScreenshotBodyFailure(t, fetch(t, sources[kind]), http.StatusForbidden, denied)
					t.Logf("GET status=%d kind=%v elapsed=%v since last issue", http.StatusForbidden, denied, time.Since(lastIssued))
				})
			}
			if hasUnix {
				t.Run("UDS", func(t *testing.T) {
					result := verify(t, "unix", socket, probe)
					failure := result.GetError()
					if failure.GetCode() != "screenshot_failure" || failure.GetScreenshotFailure().GetKind() != denied ||
						result.GetSuccess() != nil {
						t.Fatalf("Verify after expiration: code=%q kind=%v success=%t",
							failure.GetCode(), failure.GetScreenshotFailure().GetKind(), result.GetSuccess() != nil)
					}
					t.Logf("UDS kind=%v elapsed=%v since last issue", denied, time.Since(lastIssued))
				})
			}
		})
		t.Run("refreshed", issueAndRead)
	})
	stop := start(t)
	issuer := connect(t)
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
			probe := probeFrom(t, issuer)
			if hasUnix {
				assertScreenshotFileIdentity(t, path, verify(t, "unix", socket, probe).GetSuccess().GetFileIdentity())
			}
		})
	})
	if !hasUnix {
		return
	}
	t.Run("replacement", func(t *testing.T) {
		previous := probeFrom(t, issuer)
		// Restart the listeners over the same Core, Session, file and signing authority.
		stop()
		start(t)
		ordinary := connect(t)
		if got := verify(t, "unix", socket, previous).GetError().GetScreenshotFailure().GetKind(); got != sessionpb.ScreenshotFailureKind_SCREENSHOT_FAILURE_KIND_ACCESS_DENIED {
			t.Errorf("previous Gateway proof error = %v, want access denied", got)
		}
		probe := probeFrom(t, ordinary)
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

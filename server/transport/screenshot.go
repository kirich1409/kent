package transport

import (
	"context"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"path/filepath"

	connectionpb "core/shared/protoapi/gen/kent/api/connection"
	sessionpb "core/shared/protoapi/gen/kent/api/session"
	"core/shared/rpcwire"

	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"
)

const (
	ScreenshotBodyPath         = "/session-screenshot"
	ScreenshotProofSubprotocol = "kent.screenshot-local-proof"
	screenshotVerifyMethod     = "VerifyScreenshotLocalAccess"
)

type screenshotLocalListenerKey struct{}

func ScreenshotLocalConnContext(ctx context.Context, conn net.Conn) context.Context {
	if _, ok := conn.LocalAddr().(*net.UnixAddr); ok {
		return context.WithValue(ctx, screenshotLocalListenerKey{}, true)
	}
	return ctx
}

func serverPathSyntax() connectionpb.PathSyntax {
	if filepath.Separator == '\\' {
		return connectionpb.PathSyntax_PATH_SYNTAX_WINDOWS
	}
	return connectionpb.PathSyntax_PATH_SYNTAX_POSIX
}

func isScreenshotVerify(binding gatewayBinaryBinding) bool {
	return binding.operation.Descriptor.FullName() == "kent.api.session.ReadService."+screenshotVerifyMethod
}

type screenshotError sessionpb.ScreenshotFailureKind

func (e screenshotError) Error() string { return sessionpb.ScreenshotFailureKind(e).String() }

const screenshotOperationUnavailable = screenshotError(sessionpb.ScreenshotFailureKind_SCREENSHOT_FAILURE_KIND_OPERATION_UNAVAILABLE)

func screenshotFailureDetail(err error) proto.Message {
	var failure screenshotError
	if errors.As(err, &failure) {
		return &sessionpb.ScreenshotFailure{Kind: sessionpb.ScreenshotFailureKind(failure)}
	}
	if errors.Is(err, errSessionOutsideActiveProject) {
		return &sessionpb.ScreenshotFailure{Kind: sessionpb.ScreenshotFailureKind_SCREENSHOT_FAILURE_KIND_ACCESS_DENIED}
	}
	return binaryInternalFailure(err)
}

func registerScreenshotGatewayBinaryBindings(bindings map[string]gatewayBinaryBinding, service protoreflect.ServiceDescriptor) error {
	return errors.Join(
		registerGatewayBinaryUnary(
			bindings, service, "ResolveScreenshotSource", gatewayBinaryCoreActiveOrdinary,
			func() *sessionpb.ScreenshotSourceRequest { return &sessionpb.ScreenshotSourceRequest{} },
			func(request *sessionpb.ScreenshotSourceRequest) (routeScopeParams, error) {
				return runtimeControlScope(request.GetSessionId()), nil
			},
			func(*Gateway, context.Context, *connectionState, *sessionpb.ScreenshotSourceRequest) (*sessionpb.ScreenshotSourceSuccess, error) {
				return nil, screenshotOperationUnavailable
			},
			func(_ *Gateway, _ *connectionState, _ *sessionpb.ScreenshotSourceRequest, err error) proto.Message {
				return screenshotFailureDetail(err)
			},
		),
		registerGatewayBinaryUnary(
			bindings, service, screenshotVerifyMethod, gatewayBinaryPreCoreOrdinary,
			func() *sessionpb.VerifyScreenshotLocalAccessRequest {
				return &sessionpb.VerifyScreenshotLocalAccessRequest{}
			},
			nil, // Scope for this dedicated call comes from its verified capability.
			func(g *Gateway, ctx context.Context, _ *connectionState, _ *sessionpb.VerifyScreenshotLocalAccessRequest) (*sessionpb.VerifyScreenshotLocalAccessSuccess, error) {
				if ctx.Value(screenshotLocalListenerKey{}) != true ||
					!rpcwire.HasNegotiatedSubprotocol(ctx, ScreenshotProofSubprotocol) {
					return nil, screenshotError(sessionpb.ScreenshotFailureKind_SCREENSHOT_FAILURE_KIND_NOT_LOCAL)
				}
				if err := g.requireCoreActive(); err != nil {
					return nil, err
				}
				return nil, screenshotOperationUnavailable
			},
			func(_ *Gateway, _ *connectionState, _ *sessionpb.VerifyScreenshotLocalAccessRequest, err error) proto.Message {
				return screenshotFailureDetail(err)
			},
		),
	)
}

func (g *Gateway) ScreenshotHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != ScreenshotBodyPath {
			http.NotFound(w, r)
			return
		}
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", http.MethodGet)
			writeScreenshotFailure(w, http.StatusMethodNotAllowed, sessionpb.ScreenshotFailureKind_SCREENSHOT_FAILURE_KIND_INVALID_METHOD)
			return
		}
		writeScreenshotFailure(w, http.StatusServiceUnavailable, sessionpb.ScreenshotFailureKind_SCREENSHOT_FAILURE_KIND_OPERATION_UNAVAILABLE)
	})
}

func writeScreenshotFailure(w http.ResponseWriter, status int, kind sessionpb.ScreenshotFailureKind) {
	data, err := proto.Marshal(&sessionpb.ScreenshotFailure{Kind: kind})
	if err != nil {
		slog.Error("encode screenshot failure", "error", err)
		http.Error(w, http.StatusText(http.StatusInternalServerError), http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/protobuf")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(status)
	if _, err := w.Write(data); err != nil {
		slog.Warn("write screenshot failure", "error", err)
	}
}

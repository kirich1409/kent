package requestfixture

import (
	"io"
	"net/http"
	"net/url"
	"testing"

	sessionpb "core/shared/protoapi/gen/kent/api/session"

	"google.golang.org/protobuf/proto"
)

func FetchScreenshot(t *testing.T, client *http.Client, origin, route string, source *sessionpb.ScreenshotBodySource) *http.Response {
	t.Helper()
	relative, err := url.ParseRequestURI(source.GetUrl())
	if err != nil || relative.IsAbs() || relative.Host != "" || relative.Path != route {
		t.Fatal("expected a relative screenshot body URL on the current server")
	}
	request, err := http.NewRequestWithContext(t.Context(), http.MethodGet, origin+relative.RequestURI(), nil)
	if err != nil {
		t.Fatal("build screenshot body request")
	}
	response, err := client.Do(request)
	if err != nil {
		t.Fatal("fetch screenshot body")
	}
	return response
}

func AssertScreenshotBodyFailure(t *testing.T, response *http.Response, status int, kind sessionpb.ScreenshotFailureKind) {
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

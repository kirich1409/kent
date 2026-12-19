package transport

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"core/internal/testharness/requestfixture"
	"core/internal/testharness/scriptedllm"
	"core/internal/testharness/testsetup"
	"core/server/core"
	"core/server/llm"
	"core/server/runtimewire"
	"core/server/tools"
	"core/shared/imagefileio"
	promptpb "core/shared/protoapi/gen/kent/api/prompt"
	runtimepb "core/shared/protoapi/gen/kent/api/runtime"
	sessionpb "core/shared/protoapi/gen/kent/api/session"
	transcriptpb "core/shared/protoapi/gen/kent/api/transcript"
	"core/shared/runtimeids"
	"core/shared/toolspec"
)

func TestMain(m *testing.M) {
	imagefileio.ExitIfWorker(os.Args[1:], os.Stdin, os.Stdout, os.Stderr)
	os.Exit(m.Run())
}

func TestSessionScreenshotRuntimeBoundaries(t *testing.T) {
	dir := testsetup.NonTemporaryDirectory(t, "kent-screenshot-", tools.IsPathInTemporaryDir)
	outside := filepath.Join(dir, "approved.png")
	putScreenshot(t, outside, screenshotPNG(t))
	input, err := json.Marshal(map[string]string{"path": outside})
	if err != nil {
		t.Fatal(err)
	}
	view := llm.ToolCall{ID: "view-outside", Name: string(toolspec.ToolViewImage), Input: input}
	entered := make(chan struct{})
	gate, release := context.WithCancel(t.Context())
	defer release()
	final := scriptedllm.FinalAnswer("done")
	final.ExpectedToolResults = []scriptedllm.ExpectedToolResult{{CallID: string(view.ID), Name: view.Name}}
	final.BeforeResponse = func(ctx context.Context) error {
		close(entered)
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-gate.Done():
			return nil
		}
	}
	model := scriptedllm.NewClient(scriptedllm.Script{Steps: []scriptedllm.Step{
		scriptedllm.ToolBatch("inspect", view), final,
	}})
	t.Setenv("HOME", t.TempDir())
	configureGatewayTestServerPort(t)
	cfg := resolveGatewayTestConfig(t, t.TempDir()).Config
	store := testsetup.OpenStore(t, cfg.PersistenceRoot)
	binding := registerGatewayTestBinding(t, store, cfg)
	app, _ := newGatewayTestServerForConfigOptions(t, cfg, store, core.Options{
		RuntimeClientFactory: runtimewire.RuntimeClientFactoryFunc(func(context.Context, runtimewire.RuntimeClientRequest) (llm.Client, error) {
			return model, nil
		}),
	})
	sessionID := createGatewayAuthoritativeSession(t, app).Meta().SessionID
	activateGatewayController(t, app, sessionID)
	selector := requestfixture.Selector(t, sessionID)
	_, err = app.RuntimeControlClient().SubmitUserTurn(t.Context(), &runtimepb.SubmitUserTurnRequest{
		QueueItemId: runtimeids.NewQueueItemID().String(), SessionId: sessionID,
		Input: &runtimepb.UserTurnInput{Input: &runtimepb.UserTurnInput_Text{Text: "inspect file"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	var approval *promptpb.Approval
	waitForGatewayCondition(t, "view_image Approval", func() bool {
		pending, err := app.ApprovalViewClient().ListPendingApprovalsBySession(t.Context(), &promptpb.ListPendingRequest{SessionId: selector})
		if err != nil {
			t.Fatal(err)
		}
		if len(pending.GetApprovals()) != 1 {
			return false
		}
		approval = pending.GetApprovals()[0]
		return true
	})
	if approval.GetToolCallId() != string(view.ID) || len(approval.GetAccessTargets()) != 1 ||
		approval.GetAccessTargets()[0].GetRequestedPath() != outside {
		t.Fatal("expected view_image Approval for the external screenshot")
	}
	answer, err := app.PromptControlClient().AnswerPromptBatch(t.Context(), &promptpb.AnswerBatchRequest{
		SessionId: selector, StepId: approval.GetStepId(),
		Entries: []*promptpb.AnswerBatchEntry{{
			ToolCallId: approval.GetToolCallId(),
			Answer: &promptpb.AnswerBatchEntry_ApprovalAnswer{ApprovalAnswer: &promptpb.ApprovalAnswer{
				Decision: promptpb.ApprovalDecision_APPROVAL_DECISION_ALLOW_SESSION,
			}},
		}},
	})
	if err != nil || len(answer.GetResults()) != 1 || answer.GetResults()[0].GetOutcome() != promptpb.AnswerBatchOutcome_ANSWER_BATCH_OUTCOME_RESOLVED {
		t.Fatalf("approve view_image for Session: %v, %v", answer, err)
	}
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatalf("Runtime did not resume after view_image Approval; model calls=%d", len(model.Requests()))
	}
	active := func(t *testing.T) {
		t.Helper()
		result, err := app.SessionViewClient().GetSessionMainView(t.Context(), &sessionpb.MainViewRequest{SessionId: selector})
		if err != nil || result.GetMainView().GetActivity().GetActiveStep().GetStepId() != approval.GetStepId() {
			t.Fatalf("expected the original active Agent Step; activity=%v err=%v", result.GetMainView().GetActivity(), err)
		}
	}
	active(t)
	gateway, err := NewGateway(app, gatewayTestIdentity())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(gateway.Close)
	server := newScreenshotHTTPTestServer(t, gateway)
	conn := attachScreenshotProject(t, server, binding.ProjectID, binding.WorkspaceID)
	t.Run("Tool Approval does not grant screenshot access", func(t *testing.T) {
		result := resolveScreenshotOriginal(t, conn, sessionID, outside)
		if got := result.GetError().GetScreenshotFailure().GetKind(); got != sessionpb.ScreenshotFailureKind_SCREENSHOT_FAILURE_KIND_ACCESS_DENIED {
			t.Fatalf("Resolve after view_image Session Approval = %v, want access denied", got)
		}
	})
	t.Run("cancel delivery", func(t *testing.T) {
		path := filepath.Join(cfg.WorkspaceRoot, "report.png")
		putScreenshot(t, path, screenshotPNG(t))
		source := requireScreenshotBodySource(t, resolveScreenshotOriginal(t, conn, sessionID, path))
		cancelScreenshotDelivery(t, gateway.ScreenshotHandler(), source)
		active(t)
	})
	release()
	waitForGatewayCondition(t, "the running turn to commit its final answer", func() bool {
		result, err := app.SessionViewClient().GetLatestCommittedAssistantFinalAnswer(t.Context(), &transcriptpb.LatestFinalAnswerRequest{SessionId: selector})
		if err != nil {
			t.Fatal(err)
		}
		return result.Answer != nil
	})
}

// Keep delivery in progress even for a tiny PNG until the client disconnects.
type screenshotPartialWriter struct {
	http.ResponseWriter
	ctx context.Context
}

func (w screenshotPartialWriter) Write(body []byte) (int, error) {
	if len(body) == 0 {
		return 0, nil
	}
	n, err := w.ResponseWriter.Write(body[:1])
	if err != nil {
		return n, err
	}
	if err := http.NewResponseController(w.ResponseWriter).Flush(); err != nil {
		return n, err
	}
	<-w.ctx.Done()
	return n, w.ctx.Err()
}

func cancelScreenshotDelivery(t *testing.T, handler http.Handler, source *sessionpb.ScreenshotBodySource) {
	t.Helper()
	finished := make(chan error, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
		defer cancel()
		defer func() { finished <- ctx.Err() }()
		handler.ServeHTTP(screenshotPartialWriter{w, ctx}, r)
	}))
	defer server.Close()
	response := fetchScreenshot(t, server, source)
	if response.ContentLength <= 1 {
		_ = response.Body.Close()
		t.Fatal("expected a screenshot body longer than the delivered prefix")
	}
	defer func() { _ = response.Body.Close() }()
	assertScreenshotHeaders(t, response)
	if _, err := io.ReadFull(response.Body, make([]byte, 1)); err != nil {
		t.Fatal(err)
	}
	if err := response.Body.Close(); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-finished:
		if err != context.Canceled {
			t.Fatalf("expected client cancellation during delivery, got %v", err)
		}
	case <-time.After(6 * time.Second):
		t.Fatal("screenshot GET did not finish after client disconnect")
	}
}

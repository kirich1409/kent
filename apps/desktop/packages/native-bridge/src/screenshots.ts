import { invoke } from "@tauri-apps/api/core";

export type ScreenshotDraftScope = string;
export type ScreenshotDraftOffer = string;
export type ScreenshotDraftGrant = string;

export type NativeDroppedFile = Readonly<{ path: string; offer: ScreenshotDraftOffer | null }>;
export type NativeClipboardPaste =
  | Readonly<{ kind: "empty" }>
  | Readonly<{ kind: "text"; text: string }>
  | (Readonly<{ kind: "image" }> & NativeDroppedFile);

type NativeDraftScreenshot = Readonly<{
  kind: "draft";
  scope: ScreenshotDraftScope;
  grant: ScreenshotDraftGrant;
}>;
export type NativeScreenshotSource = Readonly<{ kind: "server"; url: string }> | NativeDraftScreenshot;
export type NativeScreenshotHandle = string;
type IdentityWordPair = Readonly<{ high: number; low: number }>;
export type NativeScreenshotFileIdentity = Readonly<{
  device: IdentityWordPair;
  inode: IdentityWordPair;
}>;
export type NativeLocalScreenshot =
  Readonly<{ path: string; identity: NativeScreenshotFileIdentity }> | NativeDraftScreenshot;
export type NativeScreenshotLocalAction = "check" | "open" | "reveal";
export type NativeScreenshotProofFrames = Readonly<{
  handshakeFrame: readonly number[];
  verifyFrame: readonly number[];
}>;
export type NativeScreenshotProofRequest = NativeScreenshotProofFrames &
  Readonly<{ socketPath: string; rootId: string }>;
export type NativeScreenshotProof =
  (Readonly<{ kind: "exchanged" }> & NativeScreenshotProofFrames) | Readonly<{ kind: "unconfirmed" }>;
export type NativeScreenshotLocalOutcome = Readonly<{ kind: "confirmed" | "unconfirmed" }>;
export type NativeScreenshotFailure =
  | Readonly<{ kind: "operation_unavailable" | "draft_grant_unavailable" | "transport_failure" }>
  | Readonly<{ kind: "server_failure"; status: number; body: readonly number[] }>;
export type NativeScreenshotSaveDestination =
  | Readonly<{ kind: "selected"; path: string }>
  | Readonly<{ kind: "canceled" }>
  | Readonly<{ kind: "failed"; failure: Readonly<{ kind: "operation_unavailable" | "dialog_failure" }> }>;

export type NativeScreenshotBridge = Readonly<{
  readScreenshotThumbnail(
    source: NativeScreenshotSource,
    signal?: AbortSignal,
  ): Promise<Readonly<{ mimeType: string; bytes: readonly number[] }>>;
  openScreenshotOriginal(
    source: NativeScreenshotSource,
    signal?: AbortSignal,
  ): Promise<NativeScreenshotHandle>;
  releaseScreenshotOriginal(handle: NativeScreenshotHandle): Promise<void>;
  selectScreenshotSaveDestination(
    options: Readonly<{ title: string; suggestedFilename: string }>,
  ): Promise<NativeScreenshotSaveDestination>;
  saveScreenshotCopy(
    source: NativeScreenshotSource,
    destination: string,
    signal?: AbortSignal,
  ): Promise<void>;
  exchangeScreenshotLocalProof(
    request: NativeScreenshotProofRequest,
    signal?: AbortSignal,
  ): Promise<NativeScreenshotProof>;
  inspectOrActOnLocalScreenshot(
    source: NativeLocalScreenshot,
    action: NativeScreenshotLocalAction,
    signal?: AbortSignal,
  ): Promise<NativeScreenshotLocalOutcome>;
  beginScreenshotDraft(): Promise<ScreenshotDraftScope>;
  endScreenshotDraft(scope: ScreenshotDraftScope): Promise<void>;
  claimScreenshotDraftOffers(
    scope: ScreenshotDraftScope,
    offers: readonly ScreenshotDraftOffer[],
  ): Promise<readonly ScreenshotDraftGrant[]>;
  discardScreenshotDraftOffers(offers: readonly ScreenshotDraftOffer[]): Promise<void>;
  releaseScreenshotDraftGrants(
    scope: ScreenshotDraftScope,
    grants: readonly ScreenshotDraftGrant[],
  ): Promise<void>;
}>;

async function invokeScreenshotOperation<Result>(
  command: string,
  args: Readonly<Record<string, unknown>>,
  signal: AbortSignal | undefined,
): Promise<Result> {
  signal?.throwIfAborted();
  const operationId = crypto.randomUUID();
  const cancel = () => {
    void invoke("cancel_screenshot_operation", { operationId }).catch((cause: unknown) => {
      reportError(new Error("Could not cancel native screenshot operation.", { cause }));
    });
  };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    return await invoke<Result>(command, { ...args, operationId });
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
}

export function createTauriScreenshotBridge(): NativeScreenshotBridge {
  return {
    readScreenshotThumbnail: async (source, signal) =>
      invokeScreenshotOperation("read_screenshot_thumbnail", { source }, signal),
    openScreenshotOriginal: async (source, signal) =>
      invokeScreenshotOperation("open_screenshot_original", { source }, signal),
    releaseScreenshotOriginal: async (handle) => invoke("release_screenshot_original", { handle }),
    selectScreenshotSaveDestination: async (options) => invoke("select_screenshot_save_destination", options),
    saveScreenshotCopy: async (source, destination, signal) =>
      invokeScreenshotOperation("save_screenshot_copy", { source, destination }, signal),
    exchangeScreenshotLocalProof: async (request, signal) => {
      const frames = await invokeScreenshotOperation<NativeScreenshotProofFrames | null>(
        "exchange_screenshot_local_proof",
        { request },
        signal,
      );
      return frames === null ? { kind: "unconfirmed" } : { kind: "exchanged", ...frames };
    },
    inspectOrActOnLocalScreenshot: async (source, action, signal) => {
      const confirmed = await invokeScreenshotOperation<boolean>(
        "inspect_or_act_on_local_screenshot",
        { source, action },
        signal,
      );
      return { kind: confirmed ? "confirmed" : "unconfirmed" };
    },
    beginScreenshotDraft: async () => invoke("begin_screenshot_draft"),
    endScreenshotDraft: async (scope) => invoke("end_screenshot_draft", { scope }),
    claimScreenshotDraftOffers: async (scope, offers) =>
      invoke("claim_screenshot_draft_offers", { scope, offers }),
    discardScreenshotDraftOffers: async (offers) => invoke("discard_screenshot_draft_offers", { offers }),
    releaseScreenshotDraftGrants: async (scope, grants) =>
      invoke("release_screenshot_draft_grants", { scope, grants }),
  };
}

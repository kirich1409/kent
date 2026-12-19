import { vi } from "bun:test";
import {
  createBrowserNativeBridge,
  createTauriNativeBridge,
  type NativeScreenshotFailure,
  type NativeScreenshotProofRequest,
} from "@app/native-bridge";
import { create, decode, encode, type DescMessage, type Message } from "@app/server-api-contract";
import {
  ConnectionService,
  PathSyntax,
} from "@app/server-api-contract/gen/kent/api/connection/connection_pb";
import { ReadService } from "@app/server-api-contract/gen/kent/api/session/session_pb";
import {
  ScreenshotFailureKind,
  ScreenshotFailureSchema,
  ScreenshotSourceKind,
  type ScreenshotSourceRequest,
} from "@app/server-api-contract/gen/kent/api/session/screenshot_pb";
import type { installVirtualizedScrollGeometry } from "@/test-support/resize-observer";
import { binaryAck, binaryAckUnvalidated, handshakeResult, screenshotFileIdentity } from "@/test-support/api";
import { sessionWithPrompts } from "./fixture";

const resolveSource = ReadService.method.resolveScreenshotSource;
const remoteEndpoint = "ws://remote-kent.example.test:53082/rpc";
const tunnelEndpoint = "ws://127.0.0.1:53082/rpc";
const accessDenied = { kind: ScreenshotFailureKind.ACCESS_DENIED };

export function expiredScreenshotBodyFailure(): NativeScreenshotFailure {
  return {
    kind: "server_failure",
    status: 403,
    body: Array.from(encode(ScreenshotFailureSchema, create(ScreenshotFailureSchema, accessDenied))),
  };
}

type ScreenshotHandshakeFixture = Readonly<{
  syntax: "posix" | "windows";
  rootId: string;
}>;

function screenshotHandshakeResult({ syntax, rootId }: ScreenshotHandshakeFixture) {
  return handshakeResult(rootId, syntax === "windows" ? PathSyntax.WINDOWS : PathSyntax.POSIX);
}

function screenshotHandshake(input: ScreenshotHandshakeFixture) {
  const { output } = ConnectionService.method.handshake;
  const { outcome } = decode(output, encode(output, screenshotHandshakeResult(input)));
  if (outcome.case !== "success") {
    throw new Error("Missing screenshot server identity");
  }
  const identity = outcome.value.identity;
  return {
    persistenceRootId: identity.persistenceRootId ?? null,
    pathSyntax: identity.pathSyntax === PathSyntax.WINDOWS ? ("windows" as const) : ("posix" as const),
  };
}

export function screenshotProofReply(
  request: NativeScreenshotProofRequest,
  reply: "confirmed" | "uncorrelated" | "invalid-result" | "access-denied",
) {
  const handshake = ConnectionService.method.handshake;
  const verify = ReadService.method.verifyScreenshotLocalAccess;
  const handshakeFrame = captureBinaryReply(request.handshakeFrame, (peer) => {
    binaryAck(peer, 0, handshake, {
      result: screenshotHandshakeResult({ syntax: "posix", rootId: request.rootId }),
    });
  });
  const verifyFrame = captureBinaryReply(request.verifyFrame, (peer) => {
    if (reply === "invalid-result") {
      binaryAckUnvalidated(peer, 0, verify, {
        result: create(verify.output, { outcome: { case: "success", value: {} } }),
      });
      return;
    }
    if (reply === "access-denied") {
      binaryAck(peer, 0, verify, {
        result: create(verify.output, {
          outcome: {
            case: "error",
            value: {
              code: "screenshot_failure",
              detail: { case: "screenshotFailure", value: accessDenied },
            },
          },
        }),
      });
      return;
    }
    binaryAck(peer, 0, verify, {
      ...(reply === "uncorrelated" ? { correlation: "unrelated-verify-reply" } : {}),
      result: create(verify.output, {
        outcome: { case: "success", value: { fileIdentity: screenshotFileIdentity } },
      }),
    });
  });
  return { kind: "exchanged" as const, handshakeFrame, verifyFrame };
}

function captureBinaryReply(
  frame: readonly number[],
  respond: (peer: Parameters<typeof binaryAck>[0]) => void,
): number[] {
  const frames: number[][] = [];
  respond({
    sent: [Uint8Array.from(frame)],
    receive: (result) => {
      frames.push(Array.from(new Uint8Array(result)));
    },
  });
  const [response] = frames;
  if (frames.length !== 1 || response === undefined)
    throw new Error("Expected exactly one screenshot proof response");
  return response;
}

export function screenshotThumbnail() {
  return {
    mimeType: "image/png",
    bytes: Array.from(
      atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aA3sAAAAASUVORK5CYII="),
      (octet) => octet.charCodeAt(0),
    ),
  };
}

export function screenshotNative() {
  const native = createTauriNativeBridge("macos").screenshots;
  if (native === null) throw new Error("Missing Desktop screenshot bridge");
  return native;
}

export function mountRemoteScreenshotSession(
  Sidebar: NonNullable<NonNullable<Parameters<typeof sessionWithPrompts>[3]>["Sidebar"]>,
  configure?: Parameters<typeof sessionWithPrompts>[0],
  options: Readonly<{
    platform?: "macos" | "windows" | "linux";
    skipAnimations?: boolean;
    contextualContent?: Parameters<typeof sessionWithPrompts>[2];
    transcriptHandshake?: ScreenshotHandshakeFixture;
    tunnel?: Readonly<{ resolveHandshake: ScreenshotHandshakeFixture; socketPath: string }>;
    issueDistinctOriginalUrls?: boolean;
  }> = {},
) {
  const endpoint = options.tunnel === undefined ? remoteEndpoint : tunnelEndpoint;
  const transcriptIdentity = screenshotHandshake(
    options.transcriptHandshake ?? { syntax: "posix", rootId: "008811668855aa44" },
  );
  const resolveIdentity =
    options.tunnel === undefined ? transcriptIdentity : screenshotHandshake(options.tunnel.resolveHandshake);
  const base = createBrowserNativeBridge({ platform: options.platform ?? "macos", serverEndpoint: endpoint });
  const native = screenshotNative();
  const openDefault = vi.fn(base.files.openDefault).mockResolvedValue();
  const openExternal = vi.fn(base.links.openExternal).mockResolvedValue();
  const writeText = vi.fn(base.clipboard.writeText).mockResolvedValue();
  const openOriginal = vi.fn(native.openScreenshotOriginal).mockResolvedValue("viewer-original");
  const releaseOriginal = vi.fn(native.releaseScreenshotOriginal).mockResolvedValue();
  const selectSaveDestination = vi
    .fn(native.selectScreenshotSaveDestination)
    .mockResolvedValue({ kind: "canceled" });
  const saveCopy = vi.fn(native.saveScreenshotCopy).mockResolvedValue();
  const exchangeLocalProof = vi
    .fn(native.exchangeScreenshotLocalProof)
    .mockResolvedValue({ kind: "unconfirmed" });
  const inspectOrActLocally = vi
    .fn(native.inspectOrActOnLocalScreenshot)
    .mockResolvedValue({ kind: "unconfirmed" });
  const failures = new Map<string, ScreenshotFailureKind>();
  let pendingCopy: Promise<null> | null = null;
  let originalIssues = 0;
  const bridge = {
    ...base,
    screenshots: {
      ...native,
      readScreenshotThumbnail: vi.fn().mockResolvedValue(screenshotThumbnail()),
      openScreenshotOriginal: openOriginal,
      releaseScreenshotOriginal: releaseOriginal,
      selectScreenshotSaveDestination: selectSaveDestination,
      saveScreenshotCopy: saveCopy,
      exchangeScreenshotLocalProof: exchangeLocalProof,
      inspectOrActOnLocalScreenshot: inspectOrActLocally,
      beginScreenshotDraft: vi.fn().mockResolvedValue("editor-scope"),
      endScreenshotDraft: vi.fn().mockResolvedValue(undefined),
    },
    capabilities: {
      ...base.capabilities,
      files: { ...base.capabilities.files, open: true },
      clipboard: { ...base.capabilities.clipboard, writeText: true },
    },
    clipboard: { ...base.clipboard, writeText },
    files: { ...base.files, openDefault },
    links: { ...base.links, openExternal },
  };
  const requests: ScreenshotSourceRequest[] = [];
  const routes = [
    {
      descriptor: resolveSource,
      serverIdentity: resolveIdentity,
      async resultFactory(value: Message) {
        const request = decode(resolveSource.input, encode<DescMessage>(resolveSource.input, value));
        requests.push(request);
        if (request.kind === ScreenshotSourceKind.COPY && pendingCopy !== null) await pendingCopy;
        const failure = failures.get(bodyPath(request.kind, request.path));
        if (failure !== undefined) {
          return create(resolveSource.output, {
            outcome: {
              case: "error",
              value: {
                code: "screenshot_failure",
                detail: { case: "screenshotFailure", value: { kind: failure } },
              },
            },
          });
        }
        if (request.kind === ScreenshotSourceKind.LOCAL_ACCESS) {
          const tunnel = options.tunnel;
          return create(resolveSource.output, {
            outcome: {
              case: "success",
              value: {
                source:
                  tunnel === undefined
                    ? { case: "unavailable", value: {} }
                    : {
                        case: "probe",
                        value: { socketPath: tunnel.socketPath, capability: "fixture-proof" },
                      },
              },
            },
          });
        }
        const grant =
          request.kind === ScreenshotSourceKind.ORIGINAL && options.issueDistinctOriginalUrls === true
            ? ++originalIssues
            : undefined;
        return create(resolveSource.output, {
          outcome: {
            case: "success",
            value: {
              source: {
                case: "bodySource",
                value: { url: bodyPath(request.kind, request.path, grant) },
              },
            },
          },
        });
      },
    },
  ];
  const view = sessionWithPrompts(configure, undefined, options.contextualContent, {
    routes,
    nativeBridge: bridge,
    endpoint,
    transcriptIdentity,
    Sidebar,
    skipAnimations: options.skipAnimations ?? true,
  });
  return {
    view,
    requests,
    requestedOriginals: () => requests.filter((request) => request.kind === ScreenshotSourceKind.ORIGINAL),
    requestedThumbnails: () => requests.filter((request) => request.kind === ScreenshotSourceKind.THUMBNAIL),
    requestedCopies: () => requests.filter((request) => request.kind === ScreenshotSourceKind.COPY),
    openDefault,
    openExternal,
    openOriginal,
    releaseOriginal,
    selectSaveDestination,
    saveCopy,
    exchangeLocalProof,
    inspectOrActLocally,
    originalUrl: (path: string, grant?: number) =>
      bodyUrl(ScreenshotSourceKind.ORIGINAL, path, endpoint, grant),
    copyUrl: (path: string) => bodyUrl(ScreenshotSourceKind.COPY, path, endpoint),
    holdCopyResolution: (reply: Promise<null>) => {
      pendingCopy = reply;
    },
    writeText,
    removeOriginal: (path: string) => {
      failures.set(bodyPath(ScreenshotSourceKind.ORIGINAL, path), ScreenshotFailureKind.FILE_MISSING);
    },
    restoreOriginal: (path: string) => {
      failures.delete(bodyPath(ScreenshotSourceKind.ORIGINAL, path));
    },
    failThumbnail: (path: string) => {
      failures.set(bodyPath(ScreenshotSourceKind.THUMBNAIL, path), ScreenshotFailureKind.READ_FAILED);
    },
  };
}

function bodyPath(kind: ScreenshotSourceKind, path: string, grant?: number) {
  const search = new URLSearchParams({ kind: String(kind), path });
  if (grant !== undefined) search.set("capability", String(grant));
  return `/session-screenshot?${search}`;
}

export function expectedOriginalUrl(path: string) {
  return bodyUrl(ScreenshotSourceKind.ORIGINAL, path, remoteEndpoint);
}

function bodyUrl(kind: ScreenshotSourceKind, path: string, endpoint: string, grant?: number) {
  const base = new URL(endpoint);
  base.protocol = "http:";
  return new URL(bodyPath(kind, path, grant), base).href;
}

// Streaming Markdown reveals letters in separate spans; compare the authored label.
export function screenshotCaption(label: string) {
  return (name: string, element: Element) => name === label || element.textContent === label;
}

export function resizeScreenshotComposer(
  editor: HTMLElement,
  geometry: ReturnType<typeof installVirtualizedScrollGeometry>,
  height: number,
) {
  // Happy DOM has no layout; deliver geometry for the composer surface observed by ChatShell.
  const composer = editor.closest<HTMLElement>(".chat-composer");
  if (composer === null) throw new Error("Missing measured composer surface");
  vi.spyOn(composer, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 600, height));
  geometry.resize(composer, height);
}

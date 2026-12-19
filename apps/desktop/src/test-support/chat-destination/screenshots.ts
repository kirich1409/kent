import { vi } from "bun:test";
import { createBrowserNativeBridge, createTauriNativeBridge } from "@app/native-bridge";
import { create, decode, encode, type DescMessage, type Message } from "@app/server-api-contract";
import { ReadService } from "@app/server-api-contract/gen/kent/api/session/session_pb";
import {
  ScreenshotFailureKind,
  ScreenshotSourceKind,
  type ScreenshotSourceRequest,
} from "@app/server-api-contract/gen/kent/api/session/screenshot_pb";
import { sessionWithPrompts } from "./fixture";

const resolveSource = ReadService.method.resolveScreenshotSource;
const bodyEndpoint = "http://remote-kent.example.test:53082";
const endpoint = "ws://remote-kent.example.test:53082/rpc";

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
) {
  const base = createBrowserNativeBridge({ platform: "macos", serverEndpoint: endpoint });
  const native = screenshotNative();
  const openDefault = vi.fn(base.files.openDefault).mockResolvedValue();
  const openExternal = vi.fn(base.links.openExternal).mockResolvedValue();
  const writeText = vi.fn(base.clipboard.writeText).mockResolvedValue();
  const openOriginal = vi.fn(native.openScreenshotOriginal).mockResolvedValue("viewer-original");
  const releaseOriginal = vi.fn(native.releaseScreenshotOriginal).mockResolvedValue();
  const failures = new Map<string, ScreenshotFailureKind>();
  const bridge = {
    ...base,
    screenshots: {
      ...native,
      readScreenshotThumbnail: vi.fn().mockResolvedValue(screenshotThumbnail()),
      openScreenshotOriginal: openOriginal,
      releaseScreenshotOriginal: releaseOriginal,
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
      resultFactory(value: Message) {
        const request = decode(resolveSource.input, encode<DescMessage>(resolveSource.input, value));
        requests.push(request);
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
          return create(resolveSource.output, {
            outcome: {
              case: "success",
              value: { source: { case: "unavailable", value: {} } },
            },
          });
        }
        return create(resolveSource.output, {
          outcome: {
            case: "success",
            value: {
              source: {
                case: "bodySource",
                value: { url: bodyPath(request.kind, request.path) },
              },
            },
          },
        });
      },
    },
  ];
  const view = sessionWithPrompts(configure, undefined, undefined, {
    routes,
    nativeBridge: bridge,
    endpoint,
    Sidebar,
  });
  return {
    view,
    requests,
    requestedOriginals: () => requests.filter((request) => request.kind === ScreenshotSourceKind.ORIGINAL),
    requestedThumbnails: () => requests.filter((request) => request.kind === ScreenshotSourceKind.THUMBNAIL),
    openDefault,
    openExternal,
    openOriginal,
    releaseOriginal,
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

function bodyPath(kind: ScreenshotSourceKind, path: string) {
  const search = new URLSearchParams({ kind: String(kind), path });
  return `/session-screenshot?${search}`;
}

export function expectedOriginalUrl(path: string) {
  return new URL(bodyPath(ScreenshotSourceKind.ORIGINAL, path), bodyEndpoint).href;
}

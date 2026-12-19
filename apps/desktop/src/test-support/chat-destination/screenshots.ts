import { vi } from "bun:test";
import { createBrowserNativeBridge, createTauriNativeBridge } from "@app/native-bridge";
import { create, decode, encode, type DescMessage, type Message } from "@app/server-api-contract";
import { ReadService } from "@app/server-api-contract/gen/kent/api/session/session_pb";
import {
  ScreenshotSourceKind,
  type ScreenshotSourceRequest,
} from "@app/server-api-contract/gen/kent/api/session/screenshot_pb";
import { sessionWithPrompts } from "./fixture";

const resolveSource = ReadService.method.resolveScreenshotSource;
const bodyEndpoint = "http://remote-kent.example.test:53082";
const endpoint = "ws://remote-kent.example.test:53082/rpc";

export function mountRemoteScreenshotSession() {
  const base = createBrowserNativeBridge({ platform: "macos", serverEndpoint: endpoint });
  const native = createTauriNativeBridge("macos");
  if (native.screenshots === null) throw new Error("Expected native screenshot operations");
  const openDefault = vi.fn(base.files.openDefault).mockResolvedValue();
  const openExternal = vi.fn(base.links.openExternal).mockResolvedValue();
  const openOriginal = vi.fn(native.screenshots.openScreenshotOriginal).mockResolvedValue("viewer-original");
  const bridge = {
    ...base,
    screenshots: {
      ...native.screenshots,
      readScreenshotThumbnail: vi.fn().mockResolvedValue({
        mimeType: "image/png",
        bytes: Array.from(
          atob(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aA3sAAAAASUVORK5CYII=",
          ),
          (octet) => octet.charCodeAt(0),
        ),
      }),
      openScreenshotOriginal: openOriginal,
      releaseScreenshotOriginal: vi.fn().mockResolvedValue(undefined),
      beginScreenshotDraft: vi.fn().mockResolvedValue("editor-scope"),
      endScreenshotDraft: vi.fn().mockResolvedValue(undefined),
    },
    capabilities: {
      ...base.capabilities,
      files: { ...base.capabilities.files, open: true },
    },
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
  const view = sessionWithPrompts(undefined, undefined, undefined, {
    routes,
    nativeBridge: bridge,
    endpoint,
  });
  return {
    view,
    requests,
    requestedOriginals: () => requests.filter((request) => request.kind === ScreenshotSourceKind.ORIGINAL),
    openDefault,
    openExternal,
    openOriginal,
  };
}

function bodyPath(kind: ScreenshotSourceKind, path: string) {
  const search = new URLSearchParams({ kind: String(kind), path });
  return `/session-screenshot?${search}`;
}

export function expectedOriginalUrl(path: string) {
  return new URL(bodyPath(ScreenshotSourceKind.ORIGINAL, path), bodyEndpoint).href;
}

import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { afterEach, expect, it } from "bun:test";
import { createTauriNativeBridge } from "./index";

afterEach(clearMocks);

it.each([
  { platform: "windows", nativeDrop: false },
  { platform: "macos", nativeDrop: true },
  { platform: "linux", nativeDrop: true },
] as const)(
  "sets $platform Chat pop-out file drop without taking over HTML drag on Windows",
  async ({ platform, nativeDrop }) => {
    mockWindows("main");
    const createCalls: unknown[] = [];
    mockIPC((command, args) => {
      switch (command) {
        case "plugin:window|get_all_windows":
          return ["main"];
        case "plugin:window|scale_factor":
          return 1;
        case "plugin:window|outer_position":
          return { x: 0, y: 0 };
        case "plugin:window|outer_size":
          return { width: 1100, height: 800 };
        case "dialog_window_defaults":
          return { minWidth: 400, minHeight: 400, transparent: false };
        case "plugin:webview|create_webview_window":
          createCalls.push(args);
          return undefined;
        case "apply_native_window_glass":
          return "applied";
        case "plugin:window|show":
        case "plugin:window|unminimize":
        case "plugin:window|set_focus":
          return undefined;
        default:
          throw new Error(`Unexpected Tauri command: ${command}`);
      }
    });

    const bridge = createTauriNativeBridge(platform);
    const result = await bridge.dialogs.openWindow({
      label: "chat-report",
      title: "Test conversation",
      route: "/native-chat",
      params: { sessionID: "123e4567-e89b-42d3-a456-426614174000" },
      chrome: "app",
    });
    expect(result).toBe("created");
    expect(createCalls).toHaveLength(1);
    const [create] = createCalls;
    if (typeof create !== "object" || create === null || !("options" in create)) {
      throw new Error("Missing native WebView creation options");
    }
    const { options } = create;
    if (typeof options !== "object" || options === null) {
      throw new Error("Invalid native WebView creation options");
    }
    expect(options).toMatchObject({ label: "native-dialog-chat-report" });
    // Tauri defaults to native drag enabled when dragDropEnabled is omitted.
    const handler = "dragDropEnabled" in options ? options.dragDropEnabled : true;
    expect(handler).toBe(nativeDrop);
  },
);

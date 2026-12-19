import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createTestServices } from "@/test-support/app-services";
import { screenshotNative, screenshotThumbnail } from "@/test-support/chat-destination";
import { installBrowserSetRangeText } from "@/test-support/native-bridge";
import { composerWrapper } from "@/test-support/composer";
import { useChatClipboard } from "./ChatClipboard";
import { deferred, transcriptSource } from "@/test-support/chat-runtime";
import * as ui from "@/ui";
import { ChatPromptPresenceProvider, ChatRuntimeProvider } from "@/app-facade";
import { mainViewRead, runtimeHost, transcriptPage } from "@/test-support/chat-runtime";
import { TestAppProviders } from "@/test-support/composer";
import { ChatComposer } from "./ChatComposer";
import { ChatComposerSurface } from "./ChatComposerSurface";
import { useChatComposer, target } from "./chatComposerTestFixture";
import { installChatStorageFixture } from "./chatStorageFixture";
import type { ChatInputMutationResult } from "@/api";

type ClipboardPaste = Awaited<
  ReturnType<NonNullable<ReturnType<typeof createTestServices>["nativeBridge"]["clipboard"]["paste"]>>
>;

let restoreStorage: (() => void) | undefined;
beforeEach(() => {
  restoreStorage = installChatStorageFixture();
});
afterEach(() => {
  restoreStorage?.();
  restoreStorage = undefined;
});

function clipboardServices(paste: () => Promise<ClipboardPaste>) {
  const services = createTestServices([]);
  return {
    ...services,
    nativeBridge: {
      ...services.nativeBridge,
      clipboard: { ...services.nativeBridge.clipboard, paste },
    },
  };
}

function clipboardImage(path: string): ClipboardPaste {
  return { kind: "image", path, offer: null };
}

function renderComposer(services: ReturnType<typeof clipboardServices>, draft: string, ready = false) {
  vi.spyOn(services.api.chat, "subscribeTranscript").mockReturnValue(
    transcriptSource(() => ({ close: () => undefined })),
  );
  vi.spyOn(services.api.chat, "getMainView").mockResolvedValue(mainViewRead());
  vi.spyOn(services.api.chat, "getTranscriptPage").mockResolvedValue(transcriptPage(null));
  vi.spyOn(services.api.chat, "getDraft").mockResolvedValue({ input: draft, protectedInput: null });
  vi.spyOn(services.api.chat, "persistDraft").mockResolvedValue();
  function Composer() {
    const composer = useChatComposer({
      ...target,
      submission: ready ? { kind: "ready" } : { kind: "loading" },
    });
    return (
      <ChatComposerSurface composer={composer}>
        <ChatComposer
          settings={{ kind: "loading-session", retry: () => undefined }}
          availableHeight={null}
          onHeightChange={() => undefined}
        />
      </ChatComposerSurface>
    );
  }
  return render(
    <TestAppProviders services={services}>
      <ChatPromptPresenceProvider>
        <ChatRuntimeProvider api={services.api} target={target} host={runtimeHost()}>
          <Composer />
        </ChatRuntimeProvider>
      </ChatPromptPresenceProvider>
    </TestAppProviders>,
  );
}

function clipboardScreenshotServices(path: string) {
  const offer = "paste-offer";
  const scope = "draft-editor";
  const grant = "accepted-paste";
  const base = clipboardServices(async () => ({ kind: "image", path, offer }));
  const native = screenshotNative();
  const claim = vi.fn(native.claimScreenshotDraftOffers).mockResolvedValue([grant]);
  const release = vi.fn(native.releaseScreenshotDraftGrants).mockResolvedValue();
  const read = vi.fn(native.readScreenshotThumbnail).mockResolvedValue(screenshotThumbnail());
  const services = {
    ...base,
    nativeBridge: {
      ...base.nativeBridge,
      screenshots: {
        ...native,
        beginScreenshotDraft: vi.fn().mockResolvedValue(scope),
        endScreenshotDraft: vi.fn().mockResolvedValue(undefined),
        claimScreenshotDraftOffers: claim,
        releaseScreenshotDraftGrants: release,
        readScreenshotThumbnail: read,
      },
    },
  };
  return { services, offer, scope, grant, claim, release, read };
}

it.each(["macos", "windows", "linux", "menu"] as const)(
  "pastes through the Chat composer using %s input",
  async (platform) => {
    const paste = vi.fn(async () => clipboardImage("/tmp/kent-clipboard-image.png"));
    const services = clipboardServices(paste);
    renderComposer(services, "before selected after");
    const editor = await screen.findByRole<HTMLTextAreaElement>("textbox");
    await waitFor(() => {
      expect(editor).toHaveValue("before selected after");
    });
    editor.focus();
    editor.setSelectionRange(7, 15);
    if (platform === "menu") fireEvent.paste(editor);
    else
      fireEvent.keyDown(editor, { key: "v", metaKey: platform === "macos", ctrlKey: platform !== "macos" });
    await waitFor(() => {
      expect(editor).toHaveValue("before /tmp/kent-clipboard-image.png after");
    });
    expect(paste).toHaveBeenCalledTimes(1);
  },
);

it("keeps a native screenshot bound to the pasted occurrence while identical text stays plain", async () => {
  const path = "/tmp/capture à.png";
  const originalDraft = `Existing text: ${path}\nreplace`;
  const { services, scope, offer, grant, claim, release, read } = clipboardScreenshotServices(path);
  renderComposer(services, originalDraft);
  const input = await screen.findByRole<HTMLTextAreaElement>("textbox");
  await waitFor(() => {
    expect(input).toHaveValue(originalDraft);
  });
  expect(read).not.toHaveBeenCalled();
  installBrowserSetRangeText(input);
  input.focus();
  const start = originalDraft.lastIndexOf("\n") + 1;
  input.setSelectionRange(start, originalDraft.length);
  fireEvent.paste(input);
  await waitFor(() => {
    expect(input).toHaveValue(`${originalDraft.slice(0, start)}${path}`);
  });
  await waitFor(() => {
    expect(claim).toHaveBeenCalledWith(scope, [offer]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0]?.[0]).toEqual({ kind: "draft", scope, grant });
  });
  const user = userEvent.setup({ delay: null });
  input.setSelectionRange(0, 0);
  await user.keyboard("See ");
  expect(input).toHaveValue(`See ${originalDraft.slice(0, start)}${path}`);
  expect(release).not.toHaveBeenCalled();
  input.setSelectionRange(input.value.length - path.length, input.value.length);
  await user.keyboard("{Backspace}");
  await waitFor(() => {
    expect(release).toHaveBeenCalledWith(scope, [grant]);
  });
  await user.keyboard(path);
  expect(input).toHaveValue(`See ${originalDraft.slice(0, start)}${path}`);
  expect(claim).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledTimes(1);
});

it("sends the pasted path as text and restores its preview with new input on refusal", async () => {
  const path = "/tmp/capture à.png";
  const { services, claim, release, read, scope, grant } = clipboardScreenshotServices(path);
  const reply = deferred<ChatInputMutationResult>();
  const steer = vi.spyOn(services.api.chat, "steer").mockReturnValue(reply.promise);
  vi.spyOn(services.api.chat, "listPendingWork").mockResolvedValue({ items: [] });
  renderComposer(services, "Check ", true);
  const input = await screen.findByRole<HTMLTextAreaElement>("textbox");
  await waitFor(() => {
    expect(input).toHaveValue("Check ");
  });
  installBrowserSetRangeText(input);
  input.focus();
  input.setSelectionRange("Check ".length, "Check ".length);
  fireEvent.paste(input);
  const sent = `Check ${path}`;
  await waitFor(() => {
    expect(input).toHaveValue(sent);
  });
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() => {
    expect(steer).toHaveBeenCalledWith(target, { kind: "text", text: sent }, expect.anything());
    expect(input).toHaveValue("");
  });
  fireEvent.change(input, { target: { value: "Extra detail" } });
  await act(async () => {
    reply.resolve({
      sessionID: target.sessionID,
      outcome: { kind: "not_accepted", reason: { kind: "pending_work_capacity" } },
    });
  });
  await waitFor(() => {
    expect(input).toHaveValue(`Extra detail\n${sent}`);
    expect(screen.getByRole("img", { name: "capture à.png" })).toBeVisible();
  });
  expect(steer).toHaveBeenCalledTimes(1);
  expect(claim).toHaveBeenCalledTimes(1);
  expect(release).not.toHaveBeenCalled();
  expect(read.mock.calls.at(-1)?.[0]).toEqual({ kind: "draft", scope, grant });
});

it("keeps the selected screenshot with the protected draft while browsing prompt history", async () => {
  const path = "/tmp/capture à.png";
  const { services, release, claim, read, scope, grant } = clipboardScreenshotServices(path);
  const previous = `Older prompt: ${path}`;
  vi.spyOn(services.api.chat, "getPromptHistory").mockResolvedValue([previous]);
  renderComposer(services, "Review ");
  const input = await screen.findByRole<HTMLTextAreaElement>("textbox");
  await waitFor(() => {
    expect(input).toHaveValue("Review ");
  });
  installBrowserSetRangeText(input);
  input.focus();
  input.setSelectionRange("Review ".length, "Review ".length);
  fireEvent.paste(input);
  const draft = `Review ${path}`;
  await waitFor(() => {
    expect(input).toHaveValue(draft);
    expect(read).toHaveBeenCalledTimes(1);
  });
  input.setSelectionRange(0, 0);
  fireEvent.keyDown(input, { key: "ArrowUp" });
  await waitFor(() => {
    expect(input).toHaveValue(previous);
    expect(screen.queryByRole("img", { name: "capture à.png" })).not.toBeInTheDocument();
  });
  expect(read).toHaveBeenCalledTimes(1);
  input.setSelectionRange(previous.length, previous.length);
  fireEvent.keyDown(input, { key: "ArrowDown" });
  await waitFor(() => {
    expect(input).toHaveValue(draft);
    expect(screen.getByRole("img", { name: "capture à.png" })).toBeVisible();
  });
  expect(input.selectionStart).toBe(0);
  expect(claim).toHaveBeenCalledTimes(1);
  expect(release).not.toHaveBeenCalled();
  expect(read.mock.calls.at(-1)?.[0]).toEqual({ kind: "draft", scope, grant });
});

it("replaces the selected composer text with the clipboard image path", async () => {
  const services = clipboardServices(async () => clipboardImage("/tmp/kent-clipboard-image.png"));
  const { result } = renderHook(() => useChatClipboard(), { wrapper: composerWrapper(services) });
  const input = document.createElement("textarea");
  document.body.append(input);
  input.value = "before selected after";
  input.setSelectionRange(7, 15);
  const changed = vi.fn();
  input.addEventListener("input", changed);
  act(() => {
    result.current.paste(input);
  });
  await waitFor(() => {
    expect(input.value).toBe("before /tmp/kent-clipboard-image.png after");
  });
  expect(changed).toHaveBeenCalledTimes(1);
  input.remove();
});

it.each(["plain text\nsecond line", null])(
  "pastes text or leaves an empty clipboard unchanged: %j",
  async (content) => {
    const services = clipboardServices(async () =>
      content === null ? { kind: "empty" } : { kind: "text", text: content },
    );
    const { result } = renderHook(() => useChatClipboard(), { wrapper: composerWrapper(services) });
    const input = document.createElement("textarea");
    document.body.append(input);
    input.value = "draft";
    input.setSelectionRange(5, 5);
    act(() => {
      result.current.paste(input);
    });
    await waitFor(() => {
      expect(result.current.pending).toBe(false);
    });
    expect(input.value).toBe(`draft${content ?? ""}`);
    input.remove();
  },
);

it("admits one pending paste and does not insert into a departed composer", async () => {
  const read = deferred<ClipboardPaste>();
  const paste = vi.fn(async () => read.promise);
  const services = clipboardServices(paste);
  const { result } = renderHook(() => useChatClipboard(), { wrapper: composerWrapper(services) });
  const input = document.createElement("textarea");
  document.body.append(input);
  input.value = "draft";
  act(() => {
    result.current.paste(input);
  });
  await waitFor(() => {
    expect(result.current.pending).toBe(true);
  });
  act(() => {
    result.current.paste(input);
  });
  input.remove();
  await act(async () => {
    read.resolve(clipboardImage("/tmp/image.png"));
  });
  await waitFor(() => {
    expect(result.current.pending).toBe(false);
  });
  expect(paste).toHaveBeenCalledTimes(1);
  expect(input.value).toBe("draft");
});

it("preserves the draft and reports clipboard failures", async () => {
  const report = vi.spyOn(ui, "showStatusToast").mockImplementation(() => undefined);
  const services = clipboardServices(async () => {
    throw new Error("clipboard unavailable");
  });
  const { result } = renderHook(() => useChatClipboard(), { wrapper: composerWrapper(services) });
  const input = document.createElement("textarea");
  document.body.append(input);
  input.value = "draft";
  act(() => {
    result.current.paste(input);
  });
  await waitFor(() => {
    expect(report).toHaveBeenCalledTimes(1);
  });
  expect(input.value).toBe("draft");
  expect(result.current.pending).toBe(false);
  input.remove();
  report.mockRestore();
});

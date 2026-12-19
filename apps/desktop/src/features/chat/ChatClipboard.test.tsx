import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "bun:test";
import { act, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createTestServices } from "@/test-support/app-services";
import {
  catalog,
  opening,
  screenshotNative,
  screenshotThumbnail,
  sessionSettingsRead,
  sessionWithPrompts,
} from "@/test-support/chat-destination";
import { createBrowserNativeBridge, installBrowserSetRangeText } from "@/test-support/native-bridge";
import { row } from "@/test-support/transcript-window";
import { composerWrapper } from "@/test-support/composer";
import { useChatClipboard } from "./ChatClipboard";
import { deferred, hydration, target as session, transcriptSource } from "@/test-support/chat-runtime";
import * as ui from "@/ui";
import { ChatPromptPresenceProvider, ChatRuntimeProvider, writeBrowserStorage } from "@/app-facade";
import { appI18n } from "@/i18n";
import { mainViewRead, runtimeHost, transcriptPage } from "@/test-support/chat-runtime";
import { TestAppProviders } from "@/test-support/composer";
import { ChatComposer } from "./ChatComposer";
import { ChatComposerSurface } from "./ChatComposerSurface";
import { useChatComposer, target } from "./chatComposerTestFixture";
import { installChatStorageFixture } from "./chatStorageFixture";
import { pendingWorkItemIDFromProto, type ChatInputMutationResult, type PendingWorkItemID } from "@/api";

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

function renderComposer(services: ReturnType<typeof clipboardServices>, draft: string) {
  vi.spyOn(services.api.chat, "subscribeTranscript").mockReturnValue(
    transcriptSource(() => ({ close: () => undefined })),
  );
  vi.spyOn(services.api.chat, "getMainView").mockResolvedValue(mainViewRead());
  vi.spyOn(services.api.chat, "getTranscriptPage").mockResolvedValue(transcriptPage(null));
  vi.spyOn(services.api.chat, "getDraft").mockResolvedValue({ input: draft, protectedInput: null });
  vi.spyOn(services.api.chat, "persistDraft").mockResolvedValue();
  function Composer() {
    const composer = useChatComposer(target);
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

const file = {
  path: "/tmp/capture à.png",
  name: "capture à.png",
  offer: "paste-offer",
  grant: "accepted-paste",
};
const nextFile = { path: "/tmp/next.png", name: "next.png", offer: "next-offer", grant: "next-grant" };
const currentSession = { kind: "session", ...session } as const;

function screenshotClipboard() {
  const width = window.innerWidth;
  if (!Reflect.set(window, "innerWidth", 660)) throw new Error("Could not narrow the viewport");
  onTestFinished(() => {
    Reflect.set(window, "innerWidth", width);
  });
  const base = createBrowserNativeBridge({ platform: "macos" });
  const native = screenshotNative();
  const paste = vi.fn<() => Promise<ClipboardPaste>>().mockResolvedValue({
    kind: "image",
    path: file.path,
    offer: file.offer,
  });
  const scopes: string[] = [];
  const begin = async () => {
    const scope = crypto.randomUUID();
    scopes.push(scope);
    return scope;
  };
  const end = vi.fn(native.endScreenshotDraft).mockResolvedValue();
  const claim = vi.fn(native.claimScreenshotDraftOffers).mockResolvedValue([file.grant]);
  const release = vi.fn(native.releaseScreenshotDraftGrants).mockResolvedValue();
  const read = vi.fn(native.readScreenshotThumbnail).mockResolvedValue(screenshotThumbnail());
  const open = vi.fn(native.openScreenshotOriginal).mockResolvedValue("draft-original");
  const close = vi.fn(native.releaseScreenshotOriginal).mockResolvedValue();
  const nativeBridge = {
    ...base,
    clipboard: { ...base.clipboard, paste },
    screenshots: {
      ...native,
      beginScreenshotDraft: begin,
      endScreenshotDraft: end,
      claimScreenshotDraftOffers: claim,
      discardScreenshotDraftOffers: vi.fn(native.discardScreenshotDraftOffers).mockResolvedValue(),
      releaseScreenshotDraftGrants: release,
      readScreenshotThumbnail: read,
      openScreenshotOriginal: open,
      releaseScreenshotOriginal: close,
    },
  };
  function mount(
    draft: string,
    selected: Parameters<typeof sessionWithPrompts>[1] = currentSession,
    configure?: Parameters<typeof sessionWithPrompts>[0],
  ) {
    if (selected.kind === "new_chat") writeBrowserStorage("local", "desktop.newChatDraft", draft);
    return sessionWithPrompts(
      (services) => {
        const api = services.api.chat;
        if (selected.kind === "new_chat") vi.spyOn(api, "getSettings").mockResolvedValueOnce(catalog);
        else vi.spyOn(api, "getDraft").mockResolvedValue({ input: draft, protectedInput: null });
        vi.spyOn(api, "getPromptHistory").mockResolvedValue([]);
        configure?.(services);
      },
      selected,
      undefined,
      { nativeBridge },
    );
  }
  async function source() {
    await waitFor(() => {
      expect(claim).toHaveBeenCalledTimes(1);
    });
    const scope = scopes.at(-1);
    if (scope === undefined) throw new Error("Missing editor scope");
    expect(claim).toHaveBeenCalledWith(scope, [file.offer]);
    return { kind: "draft", scope, grant: file.grant } as const;
  }
  async function inspect(original: Awaited<ReturnType<typeof source>>, name = file.name) {
    const user = userEvent.setup({ delay: null });
    const image = await screen.findByRole("img", { name });
    expect(scopes.at(-1)).toBe(original.scope);
    expect(end).not.toHaveBeenCalledWith(original.scope);
    expect(release.mock.calls.flatMap(([, grants]) => grants)).not.toContain(original.grant);
    const opens = open.mock.calls.length;
    const closes = close.mock.calls.length;
    await user.click(image);
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByRole("img", { name })).toBeVisible();
    await waitFor(() => {
      expect(open.mock.calls.slice(opens).map(([request]) => request)).toEqual([original]);
    });
    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(close.mock.calls.slice(closes)).toEqual([["draft-original"]]);
    });
  }
  return { mount, paste, claim, release, end, read, open, source, inspect, nativeBridge };
}

async function switchSession(view: ReturnType<typeof sessionWithPrompts>, draft: string) {
  const next = { ...currentSession, sessionID: crypto.randomUUID() };
  const api = view.services.api.chat;
  const settings = sessionSettingsRead();
  view.settings.mockResolvedValue({
    ...settings,
    session: { ...settings.session, sessionID: next.sessionID },
  });
  const read = mainViewRead();
  vi.spyOn(api, "getMainView").mockResolvedValue({
    ...read,
    mainView: { ...read.mainView, sessionID: next.sessionID },
  });
  vi.spyOn(api, "getTranscriptPage").mockResolvedValue({
    ...transcriptPage(null),
    sessionID: next.sessionID,
  });
  vi.spyOn(api, "getDraft").mockResolvedValue({ input: draft, protectedInput: null });
  view.select(next);
  const editor = await editorWith(draft);
  expect(api.getDraft).toHaveBeenCalledWith(next);
  return editor;
}

async function editorWith(draft: string) {
  const input = await screen.findByRole<HTMLTextAreaElement>("textbox");
  await waitFor(() => {
    expect(input).toHaveValue(draft);
  });
  installBrowserSetRangeText(input);
  input.focus();
  input.setSelectionRange(draft.length, draft.length);
  return input;
}

async function pasteImage(input: HTMLTextAreaElement, path = file.path) {
  const text = input.value.slice(0, input.selectionStart) + path + input.value.slice(input.selectionEnd);
  fireEvent.paste(input);
  await waitFor(() => {
    expect(input).toHaveValue(text);
  });
  return text;
}

function compose(input: HTMLTextAreaElement, data: string) {
  const init = { data, inputType: "insertCompositionText", bubbles: true, isComposing: true };
  fireEvent.compositionStart(input);
  fireEvent.compositionUpdate(input, { data });
  fireEvent(input, new InputEvent("beforeinput", init));
  input.setRangeText(data, input.selectionStart, input.selectionEnd, "end");
  fireEvent(input, new InputEvent("input", init));
  fireEvent.compositionEnd(input, { data });
}

function accepted(
  queueItemID: PendingWorkItemID,
  disposition: "started_turn" | "pending_steer" | "pending_queue" = "started_turn",
): ChatInputMutationResult {
  return {
    sessionID: session.sessionID,
    outcome: { kind: "accepted", queueItemID, disposition, diagnostic: null },
  };
}

function pendingMessage(id: PendingWorkItemID, lane: "queue" | "steer", text: string) {
  return {
    items: [{ id, kind: "message", lane, state: "pending", canonicalInput: text, message: { text } }],
  } as const;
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
  const { path, grant } = file;
  const originalDraft = `Existing text: ${path}\nreplace`;
  const { mount, source, claim, release, read, inspect, paste } = screenshotClipboard();
  mount(originalDraft);
  const input = await editorWith(originalDraft);
  expect(read).not.toHaveBeenCalled();
  const start = originalDraft.lastIndexOf("\n") + 1;
  input.setSelectionRange(start, originalDraft.length);
  await pasteImage(input);
  const original = await source();
  await waitFor(() => {
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0]?.[0]).toEqual(original);
  });
  const user = userEvent.setup({ delay: null });
  input.setSelectionRange(0, 0);
  await user.keyboard("See ");
  expect(input).toHaveValue(`See ${originalDraft.slice(0, start)}${path}`);
  expect(release).not.toHaveBeenCalled();
  input.setSelectionRange(input.value.length - path.length, input.value.length);
  await user.keyboard("{Backspace}");
  await waitFor(() => {
    expect(release).toHaveBeenCalledWith(original.scope, [grant]);
  });
  await user.keyboard(path);
  expect(input).toHaveValue(`See ${originalDraft.slice(0, start)}${path}`);
  expect(claim).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("img", { name: file.name })).not.toBeInTheDocument();
  paste.mockResolvedValueOnce({ kind: "image", path, offer: nextFile.offer });
  claim.mockResolvedValueOnce([nextFile.grant]);
  input.setSelectionRange(input.value.length - path.length, input.value.length);
  await pasteImage(input);
  await waitFor(() => {
    expect(claim).toHaveBeenCalledWith(original.scope, [nextFile.offer]);
  });
  await inspect({ ...original, grant: nextFile.grant });
  expect(read.mock.calls.map(([request]) => request)).toEqual([
    original,
    { ...original, grant: nextFile.grant },
  ]);
});

it.each(["first", "second"] as const)(
  "revokes just the %s of two native pastes of the same path and opens the survivor",
  async (removed) => {
    const { mount, paste, claim, release, read, source, inspect } = screenshotClipboard();
    const prefix = "Compare ";
    const separator = " with ";
    mount(prefix + separator);
    const input = await editorWith(prefix + separator);
    input.setSelectionRange(prefix.length, prefix.length);
    await pasteImage(input);
    const first = await source();
    await screen.findByRole("img", { name: file.name });
    paste.mockResolvedValueOnce({ kind: "image", path: file.path, offer: nextFile.offer });
    claim.mockResolvedValueOnce([nextFile.grant]);
    input.setSelectionRange(input.value.length, input.value.length);
    await pasteImage(input);
    const second = { ...first, grant: nextFile.grant };
    await waitFor(() => {
      expect(screen.getAllByRole("img", { name: file.name })).toHaveLength(2);
      expect(read.mock.calls.map(([request]) => request)).toEqual([first, second]);
    });
    expect(claim).toHaveBeenCalledWith(first.scope, [nextFile.offer]);
    expect(release).not.toHaveBeenCalled();
    const start = removed === "first" ? prefix.length : prefix.length + file.path.length + separator.length;
    input.setSelectionRange(start, start + file.path.length);
    await userEvent.setup({ delay: null }).keyboard("{Backspace}");
    const revoked = removed === "first" ? first : second;
    const survivor = removed === "first" ? second : first;
    await waitFor(() => {
      expect(release).toHaveBeenCalledWith(revoked.scope, [revoked.grant]);
      expect(screen.getAllByRole("img", { name: file.name })).toHaveLength(1);
    });
    expect(input).toHaveValue(
      removed === "first" ? prefix + separator + file.path : prefix + file.path + separator,
    );
    await inspect(survivor);
    expect(claim).toHaveBeenCalledTimes(2);
    expect(release).toHaveBeenCalledTimes(1);
  },
  15000,
);

it("shifts a paste past a late saved prefix and IME insertion, then revokes an edited path", async () => {
  const { mount, source, inspect, release, read } = screenshotClipboard();
  const saved = deferred<{ input: string; protectedInput: null }>();
  const prefix = `Saved: ${file.path}`;
  mount("", currentSession, ({ api }) => {
    vi.spyOn(api.chat, "getDraft").mockReturnValue(saved.promise);
  });
  const input = await editorWith("");
  fireEvent.change(input, { target: { value: "Inspect " } });
  input.setSelectionRange(input.value.length, input.value.length);
  const typed = await pasteImage(input);
  await act(async () => {
    saved.resolve({ input: prefix, protectedInput: null });
  });
  const combined = `${prefix}\n${typed}`;
  await waitFor(() => {
    expect(input).toHaveValue(combined);
  });
  input.setSelectionRange(0, 0);
  compose(input, "画像 ");
  expect(input).toHaveValue(`画像 ${combined}`);
  const original = await source();
  expect(release).not.toHaveBeenCalled();
  await inspect(original);
  const start = input.value.length - file.path.length;
  input.setSelectionRange(start + 5, start + 6);
  compose(input, "図");
  expect(input).toHaveValue(`画像 ${prefix}\nInspect /tmp/図apture à.png`);
  await waitFor(() => {
    expect(release).toHaveBeenCalledWith(original.scope, [original.grant]);
    expect(screen.queryByRole("img", { name: file.name })).not.toBeInTheDocument();
  });
  expect(read.mock.calls.map(([request]) => request)).toEqual([original]);
});

it.each(["claim", "thumbnail"] as const)(
  "drops a late %s after the pasted occurrence is replaced with identical plain text",
  async (operation) => {
    const { mount, claim, read, release, open, source } = screenshotClipboard();
    const grants = deferred<readonly string[]>();
    const thumbnail = deferred<ReturnType<typeof screenshotThumbnail>>();
    if (operation === "claim") claim.mockReturnValueOnce(grants.promise);
    else read.mockReturnValueOnce(thumbnail.promise);
    mount("Look ");
    const input = await editorWith("Look ");
    const draft = await pasteImage(input);
    const original = await source();
    if (operation === "thumbnail") {
      await waitFor(() => {
        expect(read.mock.calls.map(([request]) => request)).toEqual([original]);
      });
    }
    fireEvent.change(input, { target: { value: "Look " } });
    fireEvent.change(input, { target: { value: draft } });
    if (operation === "thumbnail") {
      await waitFor(() => {
        expect(release).toHaveBeenCalledWith(original.scope, [original.grant]);
      });
    }
    await act(async () => {
      if (operation === "claim") grants.resolve([original.grant]);
      else thumbnail.resolve(screenshotThumbnail());
    });
    await waitFor(() => {
      expect(release).toHaveBeenCalledWith(original.scope, [original.grant]);
    });
    expect(input).toHaveValue(draft);
    expect(claim).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(operation === "claim" ? 0 : 1);
    expect(open).not.toHaveBeenCalled();
    expect(screen.queryByRole("img", { name: file.name })).not.toBeInTheDocument();
  },
);

it("ends the previous editor scope and ignores its late claim after switching Session", async () => {
  const { mount, source, end, inspect, paste, claim, release, read } = screenshotClipboard();
  const view = mount("Check ");
  const input = await editorWith("Check ");
  await pasteImage(input);
  const original = await source();
  await inspect(original);
  const grants = deferred<readonly string[]>();
  claim.mockReturnValueOnce(grants.promise);
  paste.mockResolvedValueOnce({ kind: "image", path: nextFile.path, offer: nextFile.offer });
  input.setSelectionRange(input.value.length, input.value.length);
  const draft = await pasteImage(input, nextFile.path);
  await waitFor(() => {
    expect(claim).toHaveBeenCalledWith(original.scope, [nextFile.offer]);
  });
  const editor = await switchSession(view, draft);
  await waitFor(() => {
    expect(end).toHaveBeenCalledWith(original.scope);
  });
  await act(async () => {
    grants.resolve([nextFile.grant]);
  });
  await waitFor(() => {
    expect(release).toHaveBeenCalledWith(original.scope, [nextFile.grant]);
  });
  expect(editor).toHaveValue(draft);
  expect(screen.queryByRole("img", { name: file.name })).not.toBeInTheDocument();
  expect(screen.queryByRole("img", { name: nextFile.name })).not.toBeInTheDocument();
  expect(read.mock.calls.map(([request]) => request)).toEqual([original]);
});

it("discards a clipboard offer that arrives after the originating editor closes", async () => {
  const { mount, paste, claim, read, nativeBridge } = screenshotClipboard();
  const clipboard = deferred<ClipboardPaste>();
  paste.mockReturnValueOnce(clipboard.promise);
  const view = mount("First");
  const input = await editorWith("First");
  fireEvent.paste(input);
  await waitFor(() => {
    expect(paste).toHaveBeenCalledTimes(1);
  });
  const replacement = await switchSession(view, "Second");
  await act(async () => {
    clipboard.resolve({ kind: "image", path: file.path, offer: file.offer });
  });
  await waitFor(() => {
    expect(nativeBridge.screenshots.discardScreenshotDraftOffers).toHaveBeenCalledWith([file.offer]);
  });
  expect(replacement).toHaveValue("Second");
  expect(input).toHaveValue("First");
  expect(claim).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
});

it("can send the path when the native thumbnail is unavailable", async () => {
  const { mount, source, read, open } = screenshotClipboard();
  read.mockRejectedValueOnce({ kind: "operation_unavailable" });
  const view = mount("Review ");
  const steer = vi
    .spyOn(view.services.api.chat, "steer")
    .mockImplementation(async (_, __, id) => accepted(id));
  const input = await editorWith("Review ");
  const sent = await pasteImage(input);
  const original = await source();
  await waitFor(() => {
    expect(read.mock.calls.map(([request]) => request)).toEqual([original]);
  });
  const send = screen.getByRole("button", { name: appI18n.t("chatComposer.send") });
  expect(send).toBeEnabled();
  expect(input).toHaveValue(sent);
  fireEvent.click(send);
  await waitFor(() => {
    expect(steer).toHaveBeenCalledWith(currentSession, { kind: "text", text: sent }, expect.anything());
    expect(input).toHaveValue("");
  });
  expect(open).not.toHaveBeenCalled();
});

it("sends the pasted path as text and restores its preview with new input on refusal", async () => {
  const { mount, claim, release, source, inspect } = screenshotClipboard();
  const reply = deferred<ChatInputMutationResult>();
  const view = mount("Check ");
  const steer = vi.spyOn(view.services.api.chat, "steer").mockReturnValueOnce(reply.promise);
  const input = await editorWith("Check ");
  const sent = await pasteImage(input);
  const original = await source();
  await inspect(original);
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() => {
    expect(steer).toHaveBeenCalledWith(currentSession, { kind: "text", text: sent }, expect.anything());
    expect(input).toHaveValue("");
    expect(screen.queryByRole("img", { name: file.name })).not.toBeInTheDocument();
  });
  fireEvent.change(input, { target: { value: "Extra detail" } });
  await act(async () => {
    reply.resolve({
      sessionID: session.sessionID,
      outcome: { kind: "not_accepted", reason: { kind: "pending_work_capacity" } },
    });
  });
  const retryText = `Extra detail\n${sent}`;
  await waitFor(() => {
    expect(input).toHaveValue(retryText);
  });
  await inspect(original);
  expect(steer).toHaveBeenCalledTimes(1);
  expect(claim).toHaveBeenCalledTimes(1);
  expect(release).not.toHaveBeenCalled();
  steer.mockImplementationOnce(async (_, __, id) => accepted(id));
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() => {
    expect(release).toHaveBeenCalledWith(original.scope, [file.grant]);
    expect(input).toHaveValue("");
    expect(screen.queryByRole("img", { name: file.name })).not.toBeInTheDocument();
  });
  expect(steer.mock.calls.map(([, activation]) => activation)).toEqual([
    { kind: "text", text: sent },
    { kind: "text", text: retryText },
  ]);
  expect(claim).toHaveBeenCalledTimes(1);
});

it("keeps the selected screenshot with the protected draft while browsing prompt history", async () => {
  const { mount, release, claim, read, source, inspect } = screenshotClipboard();
  const previous = `Older prompt: ${file.path}`;
  mount("Review ", currentSession, ({ api }) => {
    vi.spyOn(api.chat, "getPromptHistory").mockResolvedValue([previous]);
  });
  const input = await editorWith("Review ");
  const draft = await pasteImage(input);
  const original = await source();
  await inspect(original);
  input.setSelectionRange(0, 0);
  fireEvent.keyDown(input, { key: "ArrowUp" });
  await waitFor(() => {
    expect(input).toHaveValue(previous);
    expect(screen.queryByRole("img", { name: file.name })).not.toBeInTheDocument();
  });
  expect(read).toHaveBeenCalledTimes(1);
  input.setSelectionRange(previous.length, previous.length);
  fireEvent.keyDown(input, { key: "ArrowDown" });
  await waitFor(() => {
    expect(input).toHaveValue(draft);
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(0);
  });
  await inspect(original);
  expect(claim).toHaveBeenCalledTimes(1);
  expect(release).not.toHaveBeenCalled();
});

it.each(["session", "new_chat"] as const)(
  "consumes only the submitted screenshot and keeps the later paste in %s",
  async (kind) => {
    const { mount, paste, claim, release, end, source, inspect } = screenshotClipboard();
    const view = mount("Check ", kind === "session" ? currentSession : opening);
    const reply = deferred<ChatInputMutationResult>();
    const steer = vi.spyOn(view.services.api.chat, "steer").mockReturnValue(reply.promise);
    const input = await editorWith("Check ");
    const sent = await pasteImage(input);
    const original = await source();
    await inspect(original);
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => {
      expect(steer).toHaveBeenCalledWith(
        expect.objectContaining({ kind }),
        { kind: "text", text: sent },
        expect.anything(),
      );
    });
    const id = steer.mock.calls[0]?.[2];
    if (id === undefined) throw new Error("Missing submitted identity");
    await waitFor(
      () => {
        expect(input).toHaveValue("");
        expect(input).not.toHaveAttribute("readonly");
        expect(screen.queryByRole("img", { name: file.name })).not.toBeInTheDocument();
      },
      { timeout: 3000 },
    );
    expect(release).not.toHaveBeenCalled();
    paste.mockResolvedValueOnce({ kind: "image", path: nextFile.path, offer: nextFile.offer });
    claim.mockResolvedValueOnce([nextFile.grant]);
    fireEvent.change(input, { target: { value: "Next " } });
    input.setSelectionRange(input.value.length, input.value.length);
    const unsent = await pasteImage(input, nextFile.path);
    await screen.findByRole("img", { name: nextFile.name });
    expect(claim).toHaveBeenCalledWith(original.scope, [nextFile.offer]);
    await act(async () => {
      reply.resolve(accepted(id));
    });
    if (kind === "new_chat") {
      await waitFor(() => {
        expect(view.services.api.chat.persistDraft).toHaveBeenCalledWith(currentSession, unsent, null);
      });
    }
    await waitFor(() => {
      expect(release).toHaveBeenCalledWith(original.scope, [original.grant]);
    });
    expect(screen.getByRole("textbox")).toHaveValue(unsent);
    expect(screen.queryByRole("img", { name: file.name })).not.toBeInTheDocument();
    await inspect({ ...original, grant: nextFile.grant }, nextFile.name);
    expect(end).not.toHaveBeenCalledWith(original.scope);
    expect(release).toHaveBeenCalledTimes(1);
    expect(claim).toHaveBeenCalledTimes(2);
    expect(steer).toHaveBeenCalledTimes(1);
  },
  15000,
);

it.each([
  ["steer", "accepted"],
  ["queue", "accepted"],
  ["steer", "not_accepted"],
  ["queue", "not_accepted"],
] as const)(
  "keeps a busy %s paste until %s and restores only the authorized occurrence",
  async (lane, outcome) => {
    const { mount, claim, release, read, open, source, inspect } = screenshotClipboard();
    const view = mount("Check ");
    const reply = deferred<ChatInputMutationResult>();
    const deliver = vi.spyOn(view.services.api.chat, lane).mockReturnValue(reply.promise);
    const input = await editorWith("Check ");
    await waitFor(() => {
      expect(view.handlers).toHaveLength(1);
    });
    await act(async () => {
      view.handlers[0]?.onEvent({ sequence: 1, kind: "hydration", payload: hydration() });
    });
    await screen.findByRole("button", { name: appI18n.t("chatComposer.stop") });
    const sent = await pasteImage(input);
    if (outcome === "not_accepted") await inspect(await source());
    fireEvent.keyDown(input, { key: "Enter", metaKey: lane === "queue" });
    await waitFor(() => {
      expect(deliver).toHaveBeenCalledWith(currentSession, { kind: "text", text: sent }, expect.anything());
      expect(input).toHaveAttribute("readonly");
    });
    expect(input).toHaveValue(sent);
    const id = deliver.mock.calls[0]?.[2];
    if (id === undefined) throw new Error("Missing Pending Work identity");
    const original = await source();
    expect(await screen.findByRole("img", { name: file.name })).toBeVisible();
    expect(release).not.toHaveBeenCalled();
    if (outcome === "not_accepted") {
      expect(input).toHaveAttribute("readonly");
      await act(async () => {
        reply.resolve({
          sessionID: session.sessionID,
          outcome: { kind: "not_accepted", reason: { kind: "pending_work_capacity" } },
        });
      });
      await waitFor(() => {
        expect(input).not.toHaveAttribute("readonly");
        expect(input).toHaveValue(sent);
      });
      await inspect(original);
      expect(deliver).toHaveBeenCalledTimes(1);
      expect(claim).toHaveBeenCalledTimes(1);
      expect(release).not.toHaveBeenCalled();
      const discard = screen.queryByRole("button", { name: appI18n.t("chatComposer.discard") });
      expect(discard).not.toBeInTheDocument();
      return;
    }
    view.pending.mockResolvedValue(pendingMessage(id, lane, sent));
    await act(async () => {
      reply.resolve(accepted(id, lane === "queue" ? "pending_queue" : "pending_steer"));
    });
    const discard = await screen.findByRole("button", { name: appI18n.t("chatComposer.discard") });
    expect(screen.getAllByText(sent)).toHaveLength(1);
    expect(input).toHaveValue("");
    expect(input).not.toHaveAttribute("readonly");
    expect(screen.queryByRole("img", { name: file.name })).not.toBeInTheDocument();
    expect(release).toHaveBeenCalledWith(original.scope, [original.grant]);
    view.pending.mockResolvedValue({ items: [] });
    const remove = vi
      .spyOn(view.services.api.chat, "removePendingWork")
      .mockResolvedValue({ kind: "message", canonicalInput: sent });
    fireEvent.click(discard);
    await waitFor(() => {
      expect(input).toHaveValue(sent);
    });
    expect(remove).toHaveBeenCalledWith(currentSession, id);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(claim).toHaveBeenCalledTimes(1);
    expect(read.mock.calls.map(([request]) => request)).toEqual([original]);
    expect(open).not.toHaveBeenCalled();
    expect(screen.queryByRole("img", { name: file.name })).not.toBeInTheDocument();
  },
  15000,
);

it("renders committed user text and discarded Pending Work without reading the referenced file", async () => {
  const { mount, read, open, claim } = screenshotClipboard();
  const pending = `Queued ${file.path}`;
  const committed = `Sent ${file.path}`;
  const id = pendingWorkItemIDFromProto(crypto.randomUUID());
  const view = mount("Draft", currentSession, ({ api }) => {
    vi.spyOn(api.chat, "getTranscriptPage").mockResolvedValue({
      ...transcriptPage(null),
      entries: [{ ...row(1), User: { Text: committed, QueueItemIDs: [crypto.randomUUID()] } }],
    });
    vi.spyOn(api.chat, "listPendingWork").mockResolvedValue(pendingMessage(id, "queue", pending));
    vi.spyOn(api.chat, "removePendingWork").mockResolvedValue({ kind: "message", canonicalInput: pending });
  });
  const input = await editorWith("Draft");
  const list = await screen.findByRole("list");
  expect(await within(list).findByText(committed)).toBeVisible();
  expect(await screen.findByText(pending)).toBeVisible();
  expect(screen.queryByRole("img", { name: file.name })).not.toBeInTheDocument();
  view.pending.mockResolvedValue({ items: [] });
  fireEvent.click(screen.getByRole("button", { name: appI18n.t("chatComposer.discard") }));
  await waitFor(() => {
    expect(input).toHaveValue(`Draft\n${pending}`);
    expect(screen.queryByText(pending)).not.toBeInTheDocument();
  });
  expect(view.services.api.chat.removePendingWork).toHaveBeenCalledWith(currentSession, id);
  expect(screen.queryByRole("img", { name: file.name })).not.toBeInTheDocument();
  expect(claim).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
}, 15000);

it.each(["session", "new_chat"] as const)(
  "loads saved %s paths as plain text, including a protected Session draft",
  async (kind) => {
    const { mount, read, open, claim } = screenshotClipboard();
    const draft = `Saved ${file.path}`;
    const protectedInput = `Protected ${nextFile.path}`;
    const view = mount(draft, kind === "session" ? currentSession : opening, ({ api }) => {
      vi.spyOn(api.chat, "getDraft").mockResolvedValue({ input: draft, protectedInput });
      vi.spyOn(api.chat, "getPromptHistory").mockResolvedValue([draft]);
    });
    const input = await editorWith(draft);
    if (kind === "session") {
      fireEvent.change(input, { target: { value: "" } });
      input.setSelectionRange(0, 0);
      fireEvent.keyDown(input, { key: "ArrowDown" });
      await waitFor(() => {
        expect(input).toHaveValue(protectedInput);
      });
    } else {
      expect(view.services.api.chat.getDraft).not.toHaveBeenCalled();
    }
    expect(screen.queryByRole("img", { name: file.name })).not.toBeInTheDocument();
    expect(screen.queryByRole("img", { name: nextFile.name })).not.toBeInTheDocument();
    expect(claim).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  },
);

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

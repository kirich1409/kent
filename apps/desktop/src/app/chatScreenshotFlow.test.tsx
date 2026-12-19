import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "bun:test";
import type { NativeDroppedFile } from "@app/native-bridge";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { useState, type ReactNode } from "react";

import type { ChatTranscriptMessage } from "@/api";
import { useSidebarRoots } from "@/app-facade";
import { appI18n } from "@/i18n";
import type { TestAppServices } from "@/test-support/app-services";
import {
  mountRemoteScreenshotSession,
  resizeScreenshotComposer,
  screenshotCaption,
  screenshotNative,
  screenshotThumbnail,
} from "@/test-support/chat-destination";
import { approval, question } from "@/test-support/chat-prompts";
import { deferred, hydration, mainViewRead, target, transcriptPage } from "@/test-support/chat-runtime";
import { installBrowserSetRangeText } from "@/test-support/native-bridge";
import { installVirtualizedScrollGeometry } from "@/test-support/resize-observer";
import { page, row } from "@/test-support/transcript-window";
import { ReducedMotionContext } from "@/ui";
import { MeasuredScreenshotSidebar } from "./chatScreenshotSidebarFixture";

const selection = { StepID: "0788378d-4ed2-40c3-9e97-56aaacba9b18", StreamID: "report" };
const initial = "[First](/work/first.png)";
const second = "[Second](/work/second.jpg)";

async function seedScreenshotSession(
  view: ReturnType<typeof mountRemoteScreenshotSession>["view"],
  geometry: ReturnType<typeof installVirtualizedScrollGeometry>,
  payload = hydration(),
) {
  await waitFor(() => {
    expect(view.handlers).toHaveLength(1);
    expect(view.client.isFetching()).toBe(0);
  });
  const [handler] = view.handlers;
  if (handler === undefined) throw new Error("Chat did not subscribe to the transcript");
  await act(async () => {
    handler.onOpen?.();
    handler.onEvent({ kind: "hydration", sequence: 1, payload });
    handler.onEvent(committed(initial, 2));
  });
  const list = await screen.findByRole("list");
  act(() => {
    geometry.resize(list, 600);
  });
  expect(await within(list).findByRole("link", { name: "First" })).toBeVisible();
  return { list, handler };
}

it("inserts one mixed drop and claims the two screenshot occurrences independently", async () => {
  const native = screenshotNative();
  const claim = vi.fn(native.claimScreenshotDraftOffers).mockResolvedValue(["first-grant", "second-grant"]);
  const read = vi.fn(native.readScreenshotThumbnail).mockResolvedValue(screenshotThumbnail());
  let drop: ((files: readonly NativeDroppedFile[]) => void) | null = null;
  const { view } = mountRemoteScreenshotSession(MeasuredScreenshotSidebar, (services) => {
    vi.spyOn(services.api.chat, "getDraft").mockResolvedValue({
      input: "before selected after",
      protectedInput: null,
    });
    const screenshots = services.nativeBridge.screenshots;
    if (screenshots === null) throw new Error("Expected the native screenshot bridge");
    vi.spyOn(screenshots, "claimScreenshotDraftOffers").mockImplementation(claim);
    vi.spyOn(screenshots, "readScreenshotThumbnail").mockImplementation(read);
    vi.spyOn(services.nativeBridge.window, "fileDrops").mockReturnValue(
      Stream.callback((queue) =>
        Effect.sync(() => {
          drop = (files) => {
            Queue.offerUnsafe(queue, files);
          };
        }),
      ),
    );
  });
  try {
    const input = await screen.findByRole<HTMLTextAreaElement>("textbox");
    await waitFor(() => {
      expect(drop).not.toBeNull();
      expect(input).toHaveValue("before selected after");
    });
    installBrowserSetRangeText(input);
    vi.spyOn(input, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 320, 80));
    input.focus();
    input.setSelectionRange(7, 15);
    const path = "/tmp/capture à.png";
    const documentPath = "/tmp/brief & notes.pdf";
    await act(async () => {
      drop?.([
        { path, offer: "first" },
        { path: documentPath, offer: null },
        { path, offer: "second" },
      ]);
    });
    await waitFor(() => {
      expect(input).toHaveValue(`before ${path} ${documentPath} ${path} after`);
    });
    await waitFor(() => {
      expect({ claims: claim.mock.calls, sources: read.mock.calls.map(([source]) => source) }).toEqual({
        claims: [["editor-scope", ["first", "second"]]],
        sources: [
          { kind: "draft", scope: "editor-scope", grant: "first-grant" },
          { kind: "draft", scope: "editor-scope", grant: "second-grant" },
        ],
      });
    });
  } finally {
    view.unmount();
  }
});

it.each([
  [1200, "panel"],
  [1200, "expand"],
  [1200, "resize"],
  [660, "narrow"],
] as const)(
  "opens the same screenshot at %ipx via %s and returns to the editor without losing the draft",
  async (width, mode) => {
    const previousWidth = window.innerWidth;
    if (!Reflect.set(window, "innerWidth", width)) throw new Error("Could not set test viewport width");
    const geometry = installVirtualizedScrollGeometry(600);
    const pendingThumbnail = deferred<ReturnType<typeof screenshotThumbnail>>();
    const { view, requestedOriginals, requestedThumbnails } = mountRemoteScreenshotSession(
      MeasuredScreenshotSidebar,
      (services) => {
        const screenshots = services.nativeBridge.screenshots;
        if (screenshots === null) throw new Error("Missing screenshot bridge");
        vi.spyOn(screenshots, "readScreenshotThumbnail").mockReturnValue(pendingThumbnail.promise);
      },
    );
    try {
      const { list } = await seedScreenshotSession(view, geometry);
      const editor = screen.getByRole<HTMLTextAreaElement>("textbox");
      editor.focus();
      fireEvent.change(editor, { target: { value: "Inspect this" } });
      editor.setSelectionRange(2, 6);
      await waitFor(
        () => {
          expect(requestedThumbnails().map(({ path }) => path)).toContain("/work/first.png");
        },
        { container: editor },
      );
      expect(within(list).queryByRole("img", { name: "First" })).not.toBeInTheDocument();
      expect(requestedOriginals()).toHaveLength(0);
      await act(async () => {
        pendingThumbnail.resolve(screenshotThumbnail());
      });
      expect(await within(list).findByRole("img", { name: "First" })).toBeVisible();
      expect(editor).toHaveFocus();
      expect(editor.selectionStart).toBe(2);
      expect(editor.selectionEnd).toBe(6);
      const user = userEvent.setup({ delay: null });
      if (mode === "expand") {
        await user.click(await within(list).findByRole("button", { name: appI18n.t("app.expand") }));
      } else {
        await user.click(await within(list).findByRole("img", { name: "First" }));
      }
      if (mode === "panel" || mode === "resize") {
        const sidebar = await screen.findByRole("complementary");
        expect(within(sidebar).getByRole("img", { name: "First" })).toBeVisible();
        expect(editor).toHaveFocus();
        if (mode === "panel") {
          const separator = within(sidebar).getByRole("separator", { name: appI18n.t("app.resizeSidebar") });
          fireEvent.keyDown(separator, { key: "Home" });
          expect(Number(separator.getAttribute("aria-valuenow"))).toBeGreaterThanOrEqual(400);
          const minWidth = Number(separator.getAttribute("aria-valuenow"));
          fireEvent.keyDown(separator, { key: "ArrowLeft" });
          expect(Number(separator.getAttribute("aria-valuenow"))).toBeGreaterThan(minWidth);
          expect(screen.getAllByRole("complementary")).toEqual([sidebar]);
          expect(editor).toBeVisible();
          await user.click(within(sidebar).getByRole("button", { name: appI18n.t("app.expand") }));
        } else {
          if (!Reflect.set(window, "innerWidth", 660)) throw new Error("Could not narrow the viewport");
          fireEvent(window, new Event("resize"));
        }
      }
      const viewer = await screen.findByRole("dialog");
      expect(within(viewer).getByRole("img", { name: "First" })).toBeVisible();
      expect(editor).not.toHaveFocus();
      expect(requestedOriginals().at(-1)?.path).toBe("/work/first.png");
      await user.keyboard("{Escape}");
      if (mode === "panel") {
        const sidebar = await screen.findByRole("complementary");
        expect(within(sidebar).getByRole("img", { name: "First" })).toBeVisible();
        await user.keyboard("{Escape}");
      }
      await waitFor(() => {
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
        expect(screen.queryByRole("complementary")).not.toBeInTheDocument();
        expect(editor).toHaveFocus();
      });
      expect(editor).toHaveValue("Inspect this");
      expect(editor.selectionStart).toBe(2);
      expect(editor.selectionEnd).toBe(6);
    } finally {
      view.unmount();
      geometry.restore();
      Reflect.set(window, "innerWidth", previousWidth);
    }
  },
  12000,
);

it.each(["panel", "full window"] as const)(
  "offers Zoom and Fit for the selected screenshot in the %s",
  async (surface) => {
    const previousWidth = window.innerWidth;
    if (!Reflect.set(window, "innerWidth", 1200)) throw new Error("Could not set test viewport width");
    const geometry = installVirtualizedScrollGeometry(600);
    const { view, openOriginal, requestedOriginals } =
      mountRemoteScreenshotSession(MeasuredScreenshotSidebar);
    try {
      const { list } = await seedScreenshotSession(view, geometry);
      const user = userEvent.setup({ delay: null });
      await within(list).findByRole("img", { name: "First" });
      await user.click(
        surface === "panel"
          ? within(list).getByRole("img", { name: "First" })
          : within(list).getByRole("button", { name: appI18n.t("app.expand") }),
      );
      const viewer = await screen.findByRole(surface === "panel" ? "complementary" : "dialog");
      expect(await within(viewer).findByRole("img", { name: "First" })).toBeVisible();
      const issued = requestedOriginals();
      expect(issued.map(({ path }) => path)).toEqual(["/work/first.png"]);
      expect(openOriginal).toHaveBeenCalledTimes(1);
      for (const label of [appI18n.t("chat.screenshot.zoomIn"), appI18n.t("chat.screenshot.fitView")]) {
        const action = within(viewer).getByRole("button", { name: label });
        expect(action).toBeVisible();
        expect(action).toBeEnabled();
        expect(action).not.toHaveAttribute("aria-disabled", "true");
        await user.click(action);
        expect(within(viewer).getByRole("img", { name: "First" })).toBeVisible();
        expect(requestedOriginals()).toEqual(issued);
        expect(openOriginal).toHaveBeenCalledTimes(1);
      }
    } finally {
      view.unmount();
      geometry.restore();
      Reflect.set(window, "innerWidth", previousWidth);
    }
  },
);

it("keeps the transcript at the tail when the last screenshot thumbnail increases its row height", async () => {
  const geometry = installVirtualizedScrollGeometry(600);
  const thumbnailReply = deferred<ReturnType<typeof screenshotThumbnail>>();
  const { view, requestedThumbnails } = mountRemoteScreenshotSession(
    MeasuredScreenshotSidebar,
    (services) => {
      const screenshots = services.nativeBridge.screenshots;
      if (screenshots === null) throw new Error("Missing screenshot bridge");
      vi.spyOn(screenshots, "readScreenshotThumbnail").mockReturnValue(thumbnailReply.promise);
    },
  );
  try {
    const { list } = await seedScreenshotSession(view, geometry, {
      ...hydration(),
      TailSegment: { Entries: rows(121), OlderCursor: null, HasMoreAbove: false },
    });
    const report = within(list)
      .getAllByRole("listitem")
      .find((item) => within(item).queryByRole("link", { name: "First" }) !== null);
    if (report === undefined) throw new Error("Expected the last report in the transcript viewport");
    act(() => {
      geometry.resize(report, 100);
    });
    const end = () => list.scrollHeight - list.clientHeight;
    list.scrollTop = end();
    fireEvent.scroll(list);
    const before = end();
    expect(before).toBeGreaterThan(0);
    expect(list.scrollTop).toBe(before);
    await waitFor(() => {
      expect(requestedThumbnails().map(({ path }) => path)).toContain("/work/first.png");
    });
    expect(within(report).queryByRole("img", { name: "First" })).not.toBeInTheDocument();
    await act(async () => {
      thumbnailReply.resolve(screenshotThumbnail());
    });
    expect(await within(report).findByRole("img", { name: "First" })).toBeVisible();
    act(() => {
      geometry.resize(report, 265);
    });
    await waitFor(() => {
      expect(end()).toBe(before + 165);
      expect(list.scrollTop).toBe(end());
    });
  } finally {
    view.unmount();
    geometry.restore();
  }
});

it.each([
  ["linux", "question"],
  ["windows", "approval"],
  ["macos", "question"],
] as const)("gives viewer Escape priority over %s Stop while a %s is open", async (platform, kind) => {
  const geometry = installVirtualizedScrollGeometry(600);
  const fixture = mountRemoteScreenshotSession(MeasuredScreenshotSidebar, undefined, { platform });
  const { view } = fixture;
  const stop = vi.spyOn(view.services.api.chat, "stop").mockResolvedValue("stopped");
  const active = mainViewRead();
  vi.spyOn(view.services.api.chat, "getMainView").mockResolvedValue({
    ...active,
    mainView: {
      ...active.mainView,
      activity: {
        ...active.mainView.activity,
        state: "running",
        activeStep: { stepID: selection.StepID, activeKind: "user_turn" },
      },
    },
  });
  vi.spyOn(view.services.api.chat, "getCommandCatalog").mockResolvedValue([]);
  try {
    const { list, handler } = await seedScreenshotSession(view, geometry);
    await screen.findByRole("button", { name: appI18n.t("chatComposer.stop") });
    const user = userEvent.setup({ delay: null });
    const editor = screen.getByRole("textbox");
    await user.click(await within(list).findByRole("img", { name: "First" }));
    await screen.findByRole("complementary");
    await user.type(editor, "/p");
    const suggestion = await screen.findByText("/ps");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(suggestion).not.toBeInTheDocument());
    expect(screen.getByRole("complementary")).toBeVisible();
    expect(stop).not.toHaveBeenCalled();

    const prompt = kind === "question" ? question("viewer-question") : approval("viewer-approval");
    await act(async () => {
      handler.onEvent({ kind: "prompt", sequence: 3, payload: { state: "pending", prompt } });
    });
    expect((await screen.findAllByRole("radio")).length).toBeGreaterThan(0);
    const option = screen.getAllByRole("radio")[0];
    if (option === undefined) throw new Error("Expected an active prompt option");
    option.focus();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("complementary")).not.toBeInTheDocument());
    expect(option).toBeInTheDocument();
    expect(view.answer).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();

    await act(async () => {
      handler.onEvent({
        kind: "prompt",
        sequence: 4,
        payload: { state: "resolved", toolCallID: prompt.toolCallID },
      });
    });
    expect(editor).toBeVisible();
    editor.focus();
    if (platform === "macos") {
      await user.keyboard("{Meta>}.{/Meta}");
    } else {
      await user.keyboard("{Escape}");
      expect(stop).not.toHaveBeenCalled();
      await user.keyboard("{Escape}");
    }
    await waitFor(() => {
      expect(stop).toHaveBeenCalledTimes(1);
    });
    expect(view.answer).not.toHaveBeenCalled();
  } finally {
    view.unmount();
    geometry.restore();
  }
});

it.each([true, false])(
  "settles screenshot and unrelated sidebar roots with initial reduced motion %s",
  async (initialMotion) => {
    const geometry = installVirtualizedScrollGeometry(600);
    const reduced = "Enable reduced motion";
    const reference = "Reference panel";
    const root = Symbol("reference");
    function OtherRoot() {
      const roots = useSidebarRoots();
      return (
        <button
          type="button"
          onClick={() =>
            roots.open({
              kind: "custom",
              title: reference,
              identity: root,
              content: () => <p>{reference}</p>,
            })
          }
        >
          {reference}
        </button>
      );
    }
    function Sidebar({ children }: Readonly<{ children: ReactNode }>) {
      const [reduce, setReduce] = useState(initialMotion);
      return (
        <ReducedMotionContext value={reduce}>
          <button
            type="button"
            onClick={() => {
              setReduce(true);
            }}
          >
            {reduced}
          </button>
          <MeasuredScreenshotSidebar>{children}</MeasuredScreenshotSidebar>
        </ReducedMotionContext>
      );
    }
    const { view, releaseOriginal } = mountRemoteScreenshotSession(Sidebar, undefined, {
      skipAnimations: false,
      contextualContent: <OtherRoot />,
    });
    try {
      const { list } = await seedScreenshotSession(view, geometry);
      const user = userEvent.setup({ delay: null });
      const openReference = screen.getByRole("button", { name: reference });
      await user.click(openReference);
      expect(await screen.findByRole("heading", { name: reference })).toBeVisible();
      await user.click(await within(list).findByRole("img", { name: "First" }));
      const sidebar = await screen.findByRole("complementary");
      expect(await within(sidebar).findByRole("img", { name: "First" })).toBeVisible();
      fireEvent.click(openReference);
      if (!initialMotion) fireEvent.click(screen.getByRole("button", { name: reduced }));
      expect(within(sidebar).queryByRole("img", { name: "First" })).not.toBeInTheDocument();
      expect(within(sidebar).getByRole("heading", { name: reference })).toBeVisible();
      await waitFor(() => {
        expect(releaseOriginal).toHaveBeenCalledWith("viewer-original");
      });
      expect(screen.getAllByRole("complementary")).toEqual([sidebar]);
    } finally {
      view.unmount();
      geometry.restore();
    }
  },
);

it("discards a late original from the previous Session after navigation", async () => {
  const geometry = installVirtualizedScrollGeometry(600);
  const next = { ...target, sessionID: "123e4567-e89b-42d3-a456-426614174001" };
  const pending = deferred<string>();
  const fixture = mountRemoteScreenshotSession(MeasuredScreenshotSidebar, (services) => {
    vi.spyOn(services.api.chat, "getMainView").mockImplementation(async ({ sessionID }) => {
      const read = mainViewRead();
      return { ...read, mainView: { ...read.mainView, sessionID } };
    });
    vi.spyOn(services.api.chat, "getTranscriptPage").mockImplementation(async (request) => ({
      ...transcriptPage(null),
      sessionID: request.sessionID,
    }));
  });
  const { view, openOriginal, releaseOriginal } = fixture;
  openOriginal.mockReturnValueOnce(pending.promise);
  try {
    const { list } = await seedScreenshotSession(view, geometry);
    const user = userEvent.setup({ delay: null });
    await user.click(await within(list).findByRole("img", { name: "First" }));
    await waitFor(() => {
      expect(openOriginal).toHaveBeenCalledTimes(1);
    });
    act(() => {
      view.select({ kind: "session", ...next });
    });
    await waitFor(() => {
      expect(view.handlers).toHaveLength(2);
    });
    const observer = view.handlers.at(-1);
    if (observer === undefined) throw new Error("Replacement Session did not subscribe");
    await act(async () => {
      observer.onOpen?.();
      const seed = hydration();
      observer.onEvent({
        kind: "hydration",
        sequence: 1,
        payload: { ...seed, SessionIdentity: { ...seed.SessionIdentity, SessionID: next.sessionID } },
      });
      observer.onEvent(committed(second, 2));
      pending.resolve("late-original");
    });
    const nextList = await screen.findByRole("list");
    act(() => {
      geometry.resize(nextList, 600);
    });
    expect(await within(nextList).findByRole("link", { name: "Second" })).toBeVisible();
    await waitFor(() => {
      expect(releaseOriginal).toHaveBeenCalledWith("late-original");
    });
    expect(screen.queryByRole("complementary")).not.toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("textbox")).toBeVisible();
  } finally {
    view.unmount();
    geometry.restore();
  }
});

it.each(["control", "retained", "replaced", "aborted"] as const)(
  "keeps history and draft position when the selected live screenshot is %s after the tail is trimmed",
  async (ending) => {
    const geometry = installVirtualizedScrollGeometry(600);
    const adjacentPages = new Map([
      [120, deferred<ReturnType<typeof page>>()],
      [60, deferred<ReturnType<typeof page>>()],
    ]);
    const getPage = vi.fn<TestAppServices["api"]["chat"]["getTranscriptPage"]>();
    getPage.mockImplementation(async (_target, cursor) => {
      if (cursor === undefined) return { ...page(rows(121), 120), sessionID: target.sessionID };
      const adjacent = cursor.direction === "older" ? adjacentPages.get(cursor.value) : undefined;
      if (adjacent === undefined) throw new Error("Unexpected history page");
      return adjacent.promise;
    });
    const { view, requestedOriginals, releaseOriginal } = mountRemoteScreenshotSession(
      MeasuredScreenshotSidebar,
      (services) => {
        vi.spyOn(services.api.chat, "getTranscriptPage").mockImplementation(getPage);
      },
    );
    try {
      await waitFor(() => {
        expect(view.handlers).toHaveLength(1);
        expect(view.client.isFetching()).toBe(0);
      });
      const [observer] = view.handlers;
      if (observer === undefined) throw new Error("Chat did not subscribe to the transcript");
      await act(async () => {
        observer.onOpen?.();
        observer.onEvent({
          kind: "hydration",
          sequence: 1,
          payload: {
            ...hydration(),
            TailSegment: { Entries: rows(121), OlderCursor: 120, HasMoreAbove: true },
            ActiveAssistants: [
              { ...selection, Phase: "commentary", Text: initial, SourceState: "streaming" },
            ],
          },
        });
      });
      const list = await screen.findByRole("list");
      act(() => {
        geometry.resize(list, 600);
      });
      const user = userEvent.setup({ delay: null });
      const editor = screen.getByRole<HTMLTextAreaElement>("textbox");
      await user.type(editor, "Follow up");
      editor.setSelectionRange(3, 3);
      expect(await within(list).findByRole("link", { name: screenshotCaption("First") })).toBeVisible();
      if (ending !== "control") {
        await user.click(await within(list).findByRole("img", { name: "First" }));
        const sidebar = await screen.findByRole("complementary");
        expect(within(sidebar).getByRole("img", { name: "First" })).toBeVisible();
      }
      expect(editor).toHaveFocus();
      expect(editor.selectionStart).toBe(3);

      await prependHistory(list, adjacentPages, getPage);
      expect(within(list).queryByRole("link", { name: screenshotCaption("First") })).not.toBeInTheDocument();
      // Move into history so that an overscan row precedes the viewport. The fixture
      // supplies ResizeObserver measurements; Happy DOM's DOMRects do not position rows.
      fireEvent.wheel(list, { deltaY: 1710 });
      list.scrollTop = 1710;
      fireEvent.scroll(list);
      const anchorText = row(22).User?.Text;
      if (anchorText === undefined) throw new Error("Missing readable row fixture");
      const anchor = await within(list).findByText(anchorText);
      const history = within(list)
        .getAllByRole("listitem")
        .filter((item) => item.textContent.trim());
      const [preceding] = history;
      if (preceding === undefined || preceding.contains(anchor)) {
        throw new Error("A measured preceding row and a distinct readable row are required");
      }
      act(() => {
        geometry.resize(preceding, 80);
      });
      list.scrollTop = 1670;
      fireEvent.scroll(list);
      const beforeReflow = list.scrollTop;
      act(() => {
        geometry.resize(preceding, 145);
      });
      const scrollTop = beforeReflow + 65;
      expect(list.scrollTop).toBe(scrollTop);
      expect(anchor).toBeVisible();
      await growHistoryComposer(list, { editor, geometry, scrollTop, anchorText });
      const jump = async () => user.click(screen.getByRole("button", { name: appI18n.t("chat.tail.jump") }));
      if (ending === "control") {
        await jump();
        await waitFor(() => {
          expect(getPage.mock.calls.filter(([, cursor]) => cursor === undefined)).toHaveLength(2);
        });
        return;
      }
      const sidebar = screen.getByRole("complementary");

      await act(async () => {
        observer.onEvent({
          kind: "assistant_stream_abort",
          sequence: 2,
          payload: { ...selection, StreamID: "other-report", Reason: "interrupted" },
        });
      });
      expect(within(sidebar).getByRole("img", { name: "First" })).toBeVisible();
      await act(async () => {
        observer.onEvent(
          ending === "aborted"
            ? {
                kind: "assistant_stream_abort",
                sequence: 3,
                payload: { ...selection, Reason: "interrupted" },
              }
            : committed(ending === "retained" ? `${initial}\n\n${second}` : second),
        );
      });
      if (ending === "retained") {
        expect(within(sidebar).getByRole("img", { name: "First" })).toBeVisible();
        await user.click(within(sidebar).getByRole("button", { name: "Second" }));
        await waitFor(() => {
          expect(requestedOriginals().at(-1)?.path).toBe("/work/second.jpg");
        });
        await user.click(within(sidebar).getByRole("button", { name: appI18n.t("app.close") }));
      }
      await waitFor(() => {
        expect(screen.queryByRole("complementary")).not.toBeInTheDocument();
        expect(releaseOriginal).toHaveBeenCalledWith("viewer-original");
        expect(within(list).getByText(anchorText)).toBeVisible();
        expect(list.scrollTop).toBe(scrollTop);
      });
      expect(editor).toHaveValue("Follow up");
      expect(editor.selectionStart).toBe(3);
      expect(getPage).toHaveBeenCalledTimes(3);
      if (ending !== "retained")
        expect(requestedOriginals().map(({ path }) => path)).toEqual(["/work/first.png"]);
      await jump();
      await waitFor(() => {
        expect(getPage.mock.calls.filter(([, cursor]) => cursor === undefined)).toHaveLength(2);
      });
    } finally {
      view.unmount();
      geometry.restore();
    }
  },
  12000,
);

async function growHistoryComposer(
  list: HTMLElement,
  {
    editor,
    geometry,
    scrollTop,
    anchorText,
  }: Readonly<{
    editor: HTMLElement;
    geometry: ReturnType<typeof installVirtualizedScrollGeometry>;
    scrollTop: number;
    anchorText: string;
  }>,
) {
  const beforeGrowth = list.scrollHeight;
  act(() => {
    resizeScreenshotComposer(editor, geometry, 140);
  });
  await waitFor(() => {
    expect(list.scrollHeight).toBeGreaterThan(beforeGrowth);
    expect(list.scrollTop).toBe(scrollTop);
    expect(within(list).getByText(anchorText)).toBeVisible();
  });
}

async function prependHistory(
  list: HTMLElement,
  adjacentPages: ReadonlyMap<number, ReturnType<typeof deferred<ReturnType<typeof page>>>>,
  getPage: TestAppServices["api"]["chat"]["getTranscriptPage"],
) {
  for (const [cursor, adjacent] of adjacentPages) {
    // Leave the edge before returning to it. Resolve the page after the
    // viewport settles so the next edge visit sees the new cursor.
    list.scrollTop = 480;
    fireEvent.scroll(list);
    await act(async () => {
      await new Promise(requestAnimationFrame);
    });
    fireEvent.wheel(list, { deltaY: -480 });
    list.scrollTop = 0;
    fireEvent.scroll(list);
    await waitFor(() => {
      expect(getPage).toHaveBeenCalledWith(target, { direction: "older", value: cursor });
    });
    const firstOlder = row(cursor - 59).User?.Text;
    if (firstOlder === undefined) throw new Error("Missing first row on adjacent page");
    const beforePrepend = list.scrollHeight;
    await act(async () => {
      adjacent.resolve({
        ...page(rows(cursor - 59), cursor === 60 ? null : cursor - 60, cursor),
        sessionID: target.sessionID,
      });
    });
    await waitFor(() => {
      expect(list.scrollHeight).toBeGreaterThan(beforePrepend);
    });
    list.scrollTop = 0;
    fireEvent.scroll(list);
    expect(await within(list).findByText(firstOlder)).toBeVisible();
  }
}

function rows(first: number) {
  return Array.from({ length: 60 }, (_, index) => row(first + index));
}

function committed(text: string, sequence = 3): ChatTranscriptMessage {
  return {
    kind: "committed_row",
    sequence,
    payload: {
      ...row(181),
      Kind: "assistant",
      User: null,
      Assistant: {
        ...selection,
        Text: text,
        Phase: "final_answer",
        CondensedText: "",
        committed_at_unix_ms: null,
      },
    },
  };
}

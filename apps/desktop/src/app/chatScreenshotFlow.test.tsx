import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "bun:test";
import type { NativeDroppedFile } from "@app/native-bridge";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import type { ChatTranscriptMessage } from "@/api";
import { appI18n } from "@/i18n";
import type { TestAppServices } from "@/test-support/app-services";
import {
  mountRemoteScreenshotSession,
  screenshotNative,
  screenshotThumbnail,
} from "@/test-support/chat-destination";
import { hydration, target } from "@/test-support/chat-runtime";
import { installBrowserSetRangeText } from "@/test-support/native-bridge";
import { installVirtualizedScrollGeometry } from "@/test-support/resize-observer";
import { page, row } from "@/test-support/transcript-window";
import { MeasuredScreenshotSidebar } from "./chatScreenshotSidebarFixture";

const selection = { StepID: "0788378d-4ed2-40c3-9e97-56aaacba9b18", StreamID: "report" };
const initial = "[First](/work/first.png)";
const second = "[Second](/work/second.jpg)";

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
    const { view, requestedOriginals, requestedThumbnails } =
      mountRemoteScreenshotSession(MeasuredScreenshotSidebar);
    try {
      await waitFor(() => {
        expect(view.handlers).toHaveLength(1);
        expect(view.client.isFetching()).toBe(0);
      });
      await act(async () => {
        const [observer] = view.handlers;
        if (observer === undefined) throw new Error("Chat did not subscribe to the transcript");
        observer.onEvent({ kind: "hydration", sequence: 1, payload: hydration() });
        observer.onEvent(committed(initial));
      });
      const list = await screen.findByRole("list");
      act(() => {
        geometry.resize(list, 600);
      });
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

it.each(["retained", "replaced", "aborted"] as const)(
  "keeps history and draft position when the selected live screenshot is %s after the tail is trimmed",
  async (ending) => {
    const geometry = installVirtualizedScrollGeometry(600);
    const getPage = vi.fn<TestAppServices["api"]["chat"]["getTranscriptPage"]>();
    getPage.mockImplementation(async (_target, cursor) => {
      if (cursor === undefined) return { ...page(rows(121), 120), sessionID: target.sessionID };
      if (cursor.direction === "older" && cursor.value === 120)
        return { ...page(rows(61), 60, 120), sessionID: target.sessionID };
      if (cursor.direction === "older" && cursor.value === 60)
        return { ...page(rows(1), null, 60), sessionID: target.sessionID };
      throw new Error("Unexpected history page");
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
      await user.click(await within(list).findByRole("img", { name: "First" }));
      const sidebar = await screen.findByRole("complementary");
      expect(within(sidebar).getByRole("img", { name: "First" })).toBeVisible();
      expect(editor).toHaveFocus();
      expect(editor.selectionStart).toBe(3);

      for (const cursor of [120, 60]) {
        fireEvent.wheel(list, { deltaY: -120 });
        list.scrollTop = 0;
        fireEvent.scroll(list);
        await waitFor(() => {
          expect(getPage).toHaveBeenCalledWith(target, { direction: "older", value: cursor });
          expect(view.client.isFetching()).toBe(0);
        });
      }
      await waitFor(() => {
        expect(within(list).queryByRole("img", { name: "First" })).not.toBeInTheDocument();
        expect(screen.getByTestId("virtual-boundary-next")).toBeInTheDocument();
      });
      const anchor = within(list)
        .getAllByRole("listitem")
        .find((item) => item.textContent.trim());
      if (anchor === undefined) throw new Error("Visible history row missing");
      const anchorText = anchor.textContent;
      const scrollTop = list.scrollTop;
      const relativeTop = anchor.getBoundingClientRect().top - list.getBoundingClientRect().top;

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
        expect(anchor).toBeInTheDocument();
        expect(anchor.textContent).toBe(anchorText);
        expect(anchor.getBoundingClientRect().top - list.getBoundingClientRect().top).toBe(relativeTop);
        expect(list.scrollTop).toBe(scrollTop);
        expect(screen.getByTestId("virtual-boundary-next")).toBeInTheDocument();
      });
      expect(editor).toHaveValue("Follow up");
      expect(editor.selectionStart).toBe(3);
      expect(getPage).toHaveBeenCalledTimes(3);
      if (ending !== "retained")
        expect(requestedOriginals().map(({ path }) => path)).toEqual(["/work/first.png"]);
    } finally {
      view.unmount();
      geometry.restore();
    }
  },
);

function rows(first: number) {
  return Array.from({ length: 60 }, (_, index) => row(first + index));
}

function committed(text: string): ChatTranscriptMessage {
  return {
    kind: "committed_row",
    sequence: 3,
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

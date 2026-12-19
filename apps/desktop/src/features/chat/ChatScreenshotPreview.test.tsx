import { afterEach, beforeEach, expect, it } from "bun:test";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expectedOriginalUrl, mountRemoteScreenshotSession } from "@/test-support/chat-destination";
import { hydration, target } from "@/test-support/chat-runtime";
import { installVirtualizedScrollGeometry } from "@/test-support/resize-observer";
import { row } from "@/test-support/transcript-window";
import { installChatStorageFixture } from "./chatStorageFixture";

const selection = { StepID: "948d835e-b1a4-4d06-831f-7244e216bca8", StreamID: "screenshots" };
const firstPath = "/work/agent/file é.png";
const secondPath = "/work/agent/detail.webp";
const initialPart = "Before: [First](file";
const report =
  `Before: [First](file:///work/agent/file%20%C3%A9.png)\r\n\r\n` +
  `After: [Second](${secondPath})\r\n\r\n` +
  `Detail: [First again](<file:///work/agent/file%20%C3%A9.png>)\r\n\r\n` +
  "Notes: [Ordinary](/work/agent/notes.txt) [External](https://example.test/guide)";

let restoreStorage: () => void;
beforeEach(() => {
  restoreStorage = installChatStorageFixture();
});
afterEach(() => {
  restoreStorage();
});

const linkActivations = ["primary click", "Enter", "middle click"] as const;

it.each(
  (["live", "committed"] as const).flatMap((state) => linkActivations.map((gesture) => ({ state, gesture }))),
)("opens a $state Markdown link from the Session server via $gesture", async ({ state, gesture }) => {
  const fixture = await mountReport(state);
  try {
    const { list, requestedOriginals, openDefault, openOriginal } = fixture;
    const user = userEvent.setup({ delay: null });
    const firstLink = within(list).getByRole("link", { name: reportLabel("First") });
    switch (gesture) {
      case "primary click":
        await user.click(firstLink);
        break;
      case "Enter":
        firstLink.focus();
        expect(firstLink).toHaveFocus();
        await user.keyboard("{Enter}");
        break;
      case "middle click":
        await user.pointer({ keys: "[MouseMiddle]", target: firstLink });
        break;
    }
    // Check the destinations together so the scaffold RED identifies the local default-app action.
    await waitFor(() => {
      expect({
        pathRequests: requestedOriginals().map((request) => request.path),
        localActions: openDefault.mock.calls,
        nativeOriginals: openOriginal.mock.calls.map(([source]) => source),
      }).toEqual({
        pathRequests: [firstPath],
        localActions: [],
        nativeOriginals: [{ kind: "server", url: expectedOriginalUrl(firstPath) }],
      });
    });
    expect(requestedOriginals()[0]?.sessionId?.value).toEqual({ case: "sessionId", value: target.sessionID });
  } finally {
    fixture.dispose();
  }
});

it.each(["live", "committed"] as const)(
  "keeps ordinary %s local and external link actions available in the same report",
  async (state) => {
    const fixture = await mountReport(state);
    try {
      const { list, requests, openDefault, openExternal } = fixture;
      const user = userEvent.setup({ delay: null });
      const ordinary = within(list).getByRole("link", { name: reportLabel("Ordinary") });
      await user.click(ordinary);
      await user.pointer({ keys: "[MouseMiddle]", target: ordinary });
      await user.click(within(list).getByRole("link", { name: reportLabel("External") }));
      expect(openDefault.mock.calls).toEqual([
        [{ path: "/work/agent/notes.txt" }],
        [{ path: "/work/agent/notes.txt" }],
      ]);
      expect(openExternal).toHaveBeenCalledWith("https://example.test/guide");
      expect(requests.map((request) => request.path)).not.toContain("/work/agent/notes.txt");
      expect(requests.map((request) => request.path)).not.toContain("https://example.test/guide");
    } finally {
      fixture.dispose();
    }
  },
);

async function mountReport(state: "live" | "committed") {
  const geometry = installVirtualizedScrollGeometry(600);
  const { view, ...native } = mountRemoteScreenshotSession();
  const dispose = () => {
    view.unmount();
    geometry.restore();
  };
  try {
    await waitFor(() => {
      expect(view.handlers).toHaveLength(1);
      expect(view.client.isFetching()).toBe(0);
    });
    const [handler] = view.handlers;
    if (handler === undefined) throw new Error("Expected transcript subscription");
    await act(async () => {
      handler.onEvent({
        sequence: 1,
        kind: "hydration",
        payload: {
          ...hydration(),
          TailSegment: { OlderCursor: null, HasMoreAbove: false, Entries: [row(1)] },
          ActiveAssistants:
            state === "live"
              ? [
                  {
                    ...selection,
                    Phase: "commentary",
                    Text: initialPart,
                    SourceState: "streaming",
                  },
                ]
              : [],
        },
      });
    });
    const list = await screen.findByRole("list");
    act(() => {
      geometry.resize(list, 600);
    });
    if (state === "live") {
      expect(within(list).queryByRole("link", { name: reportLabel("First") })).not.toBeInTheDocument();
      expect(native.requests).toEqual([]);
    }
    await act(async () => {
      if (state === "live") {
        handler.onEvent({
          sequence: 2,
          kind: "assistant_delta",
          payload: { ...selection, Phase: "commentary", Delta: report.slice(initialPart.length) },
        });
      } else {
        handler.onEvent({
          sequence: 2,
          kind: "committed_row",
          payload: {
            ...row(2),
            Kind: "assistant",
            User: null,
            Assistant: {
              ...selection,
              Phase: "final_answer",
              Text: report,
              CondensedText: "",
              committed_at_unix_ms: null,
            },
          },
        });
      }
    });
    await within(list).findByRole("link", { name: reportLabel("First") });
    return { list, ...native, dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}

// Streaming Markdown reveals the letters in separate spans; compare the authored label.
function reportLabel(label: string) {
  return (name: string, element: Element) => name === label || element.textContent === label;
}

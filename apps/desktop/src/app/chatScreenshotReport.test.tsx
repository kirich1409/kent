import { expect, it } from "bun:test";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { appI18n } from "@/i18n";
import { expectedOriginalUrl, mountRemoteScreenshotSession } from "@/test-support/chat-destination";
import { hydration, target } from "@/test-support/chat-runtime";
import { installVirtualizedScrollGeometry } from "@/test-support/resize-observer";
import { row } from "@/test-support/transcript-window";
import { MeasuredScreenshotSidebar } from "./chatScreenshotSidebarFixture";

const selection = { StepID: "948d835e-b1a4-4d06-831f-7244e216bca8", StreamID: "screenshots" };
const firstPath = "/work/agent/file é.png";
const secondPath = "/work/agent/detail.webp";
const initialPart = "Before: [First](file";
const report =
  `Before: [First](file:///work/agent/file%20%C3%A9.png)\r\n\r\n` +
  `After: [Second](${secondPath})\r\n\r\n` +
  `Detail: [First again](<file:///work/agent/file%20%C3%A9.png>)\r\n\r\n` +
  "Notes: [Ordinary](/work/agent/notes.txt) [External](https://example.test/guide)";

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

it.each(["live", "committed"] as const)(
  "opens the same server original for each %s caption and thumbnail, including repeated destinations",
  async (state) => {
    const fixture = await mountReport(state);
    try {
      const { list, requestedThumbnails, requestedOriginals, openOriginal, openDefault } = fixture;
      const paths = [firstPath, secondPath, firstPath];
      const captions = ["First", "Second", "First again"];
      await waitFor(() => {
        const reported = requestedThumbnails().map(({ path }) => path);
        expect(new Set(reported)).toEqual(new Set([firstPath, secondPath]));
      });
      expect(requestedOriginals()).toHaveLength(0);
      const readCaptions = () =>
        within(list)
          .getAllByRole("img")
          .map((image) => image.getAttribute("alt"));
      await waitFor(() => {
        expect(readCaptions()).toEqual(captions);
      });
      const user = userEvent.setup({ delay: null });
      for (const [index, path] of paths.entries()) {
        const label = captions[index];
        if (label === undefined) throw new Error("Missing authored caption");
        const caption = within(list).getByRole("link", { name: reportLabel(label) });
        const thumbnail = within(list).getByRole("img", { name: label });
        for (const control of [caption, thumbnail]) {
          openOriginal.mockClear();
          await user.click(control);
          await waitFor(() => {
            expect(openOriginal).toHaveBeenCalledTimes(1);
            expect(openOriginal.mock.calls[0]?.[0]).toEqual({
              kind: "server",
              url: expectedOriginalUrl(path),
            });
            expect(screen.getAllByRole("img", { name: label }).some((image) => !list.contains(image))).toBe(
              true,
            );
          });
          await user.keyboard("{Escape}");
          await waitFor(() => {
            expect(screen.queryAllByRole("img", { name: label }).every((image) => list.contains(image))).toBe(
              true,
            );
          });
        }
      }
      expect(requestedOriginals().map(({ path }) => path)).toEqual(paths.flatMap((path) => [path, path]));
      expect(openDefault).not.toHaveBeenCalled();
    } finally {
      fixture.dispose();
    }
  },
);

it.each(["caption", "thumbnail"] as const)(
  "keeps the editor and server Retry available after a missing original opened from the %s",
  async (control) => {
    const fixture = await mountReport("committed");
    try {
      const { list, removeOriginal, restoreOriginal, openOriginal, openDefault, requestedOriginals } =
        fixture;
      const user = userEvent.setup({ delay: null });
      const thumbnail = await within(list).findByRole("img", { name: "First" });
      removeOriginal(firstPath);
      await user.click(control === "caption" ? within(list).getByRole("link", { name: "First" }) : thumbnail);
      const retry = await screen.findByRole("button", { name: appI18n.t("app.retry") });
      expect(requestedOriginals().map(({ path }) => path)).toEqual([firstPath]);
      expect(openOriginal).not.toHaveBeenCalled();
      const editor = screen.getByRole("textbox");
      await user.type(editor, "Check the latest revision");
      restoreOriginal(firstPath);
      await user.click(retry);
      await waitFor(() => {
        expect(requestedOriginals().map(({ path }) => path)).toEqual([firstPath, firstPath]);
        expect(openOriginal.mock.calls[0]?.[0]).toEqual({
          kind: "server",
          url: expectedOriginalUrl(firstPath),
        });
      });
      await user.keyboard("{Escape}");
      expect(editor).toHaveValue("Check the latest revision");
      expect(openDefault).not.toHaveBeenCalled();
    } finally {
      fixture.dispose();
    }
  },
);

it("opens the server original from the label after the thumbnail fails", async () => {
  const fixture = await mountReport("live", ({ failThumbnail }) => {
    failThumbnail(firstPath);
  });
  try {
    const { list, requestedThumbnails, openOriginal, openDefault } = fixture;
    await waitFor(() => {
      expect(requestedThumbnails().map(({ path }) => path)).toContain(firstPath);
    });
    const user = userEvent.setup({ delay: null });
    await user.click(within(list).getByRole("link", { name: reportLabel("First") }));
    await waitFor(() => {
      expect(openOriginal.mock.calls[0]?.[0]).toEqual({
        kind: "server",
        url: expectedOriginalUrl(firstPath),
      });
    });
    expect(openDefault).not.toHaveBeenCalled();
  } finally {
    fixture.dispose();
  }
});

it("copies the exact committed Markdown report with the inline file paths", async () => {
  const fixture = await mountReport("committed");
  try {
    const { list, writeText } = fixture;
    const user = userEvent.setup({ delay: null });
    const reportRow = within(list)
      .getAllByRole("listitem")
      .find((item) => within(item).queryByRole("link", { name: "First" }) !== null);
    if (reportRow === undefined) throw new Error("Committed report row is missing");
    await user.click(within(reportRow).getByRole("button", { name: appI18n.t("chatTranscript.copy") }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(report);
    });
  } finally {
    fixture.dispose();
  }
});

it("waits for the end of a plain path and decodes a Markdown image destination once", async () => {
  const fixture = await mountReport("live");
  try {
    const rawPath = "/work/agent/literal%20name.JPEG";
    const imagePath = "/work/agent/encoded%20name.webp";
    const exclusions = [
      "`/work/agent/inline.png`",
      "```text\r\n/work/agent/in-log.png\r\n```",
      "open /work/agent/argument.png",
      "[Relative](./relative.png)",
      "[Home](~/relative.png)",
      "[Outside](https://example.test/remote.png)",
      "[Network](file://machine/work/agent/network.png)",
      "[Query](file:///work/agent/query.png?download=true)",
      "[Fragment](file:///work/agent/fragment.png#view)",
    ];
    await fixture.append("\r\n\r\n" + rawPath, 3);
    expect(fixture.requestedThumbnails().map(({ path }) => path)).not.toContain(rawPath);
    await fixture.append("\r\n\r\n", 4);
    await waitFor(() => {
      expect(fixture.requestedThumbnails().map(({ path }) => path)).toContain(rawPath);
    });
    await fixture.append("![Details](/work/agent/encoded%2520name.webp", 5);
    expect(fixture.requestedThumbnails().map(({ path }) => path)).not.toContain(imagePath);
    await fixture.append(`)\r\n\r\n${exclusions.join("\r\n\r\n")}`, 6);
    await waitFor(() => {
      const observed = fixture.requestedThumbnails().map(({ path }) => path);
      expect(new Set(observed)).toEqual(new Set([firstPath, secondPath, rawPath, imagePath]));
    });
    expect(fixture.requestedOriginals()).toHaveLength(0);
  } finally {
    fixture.dispose();
  }
});

async function mountReport(
  state: "live" | "committed",
  configure?: (fixture: ReturnType<typeof mountRemoteScreenshotSession>) => void,
) {
  const geometry = installVirtualizedScrollGeometry(600);
  const fixture = mountRemoteScreenshotSession(MeasuredScreenshotSidebar);
  const { view, ...native } = fixture;
  const dispose = () => {
    view.unmount();
    geometry.restore();
  };
  try {
    configure?.(fixture);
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
    const append = async (delta: string, sequence: number) => {
      await act(async () => {
        handler.onEvent({
          sequence,
          kind: "assistant_delta",
          payload: { ...selection, Phase: "commentary", Delta: delta },
        });
      });
    };
    return { list, ...native, dispose, append };
  } catch (error) {
    dispose();
    throw error;
  }
}

// Streaming Markdown reveals the letters in separate spans; compare the authored label.
function reportLabel(label: string) {
  return (name: string, element: Element) => name === label || element.textContent === label;
}

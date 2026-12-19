import { expect, it } from "bun:test";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { NativeScreenshotFailure, NativeScreenshotSaveDestination } from "@app/native-bridge";
import { create, encode } from "@app/server-api-contract";
import {
  ScreenshotFailureKind,
  ScreenshotFailureSchema,
} from "@app/server-api-contract/gen/kent/api/session/screenshot_pb";
import { appI18n } from "@/i18n";
import { screenshotFileIdentity } from "@/test-support/api";
import {
  expectedOriginalUrl,
  mountRemoteScreenshotSession,
  screenshotCaption as reportLabel,
  screenshotProofReply,
} from "@/test-support/chat-destination";
import { deferred, hydration, target } from "@/test-support/chat-runtime";
import { installVirtualizedScrollGeometry } from "@/test-support/resize-observer";
import { row } from "@/test-support/transcript-window";
import { MeasuredScreenshotSidebar } from "./chatScreenshotSidebarFixture";
import type { ChatTranscriptMessage } from "@/api";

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
          const beforeOpen = requestedOriginals().length;
          await user.click(control);
          await waitFor(() => {
            expect(
              requestedOriginals()
                .slice(beforeOpen)
                .map(({ path }) => path),
            ).toEqual([path]);
            expect(openOriginal).toHaveBeenCalledTimes(1);
            expect(openOriginal.mock.calls[0]?.[0]).toEqual({
              kind: "server",
              url: expectedOriginalUrl(path),
            });
            expect(within(screen.getByRole("complementary")).getByRole("img", { name: label })).toBeVisible();
          });
          const sidebar = screen.getByRole("complementary");
          // Both appearances of the same path must have their own position in the report.
          const neighbor = captions[index === 0 ? 1 : index - 1];
          if (neighbor === undefined) throw new Error("Missing neighboring caption");
          await user.click(within(sidebar).getByRole("button", { name: neighbor }));
          expect(await within(sidebar).findByRole("img", { name: neighbor })).toBeVisible();
          await user.click(within(sidebar).getByRole("button", { name: label }));
          expect(await within(sidebar).findByRole("img", { name: label })).toBeVisible();
          await user.keyboard("{Escape}");
          await waitFor(() => {
            expect(screen.queryByRole("complementary")).not.toBeInTheDocument();
          });
        }
      }
      for (const request of requestedOriginals()) {
        expect(request.sessionId?.value).toEqual({ case: "sessionId", value: target.sessionID });
      }
      expect(openDefault).not.toHaveBeenCalled();
    } finally {
      fixture.dispose();
    }
  },
);

it.each(
  (["live", "committed"] as const).flatMap((state) =>
    (["caption", "thumbnail"] as const).map((control) => ({ state, control })),
  ),
)(
  "keeps the $state report and editor usable after the original is missing from its $control",
  async ({ control, state }) => {
    const fixture = await mountReport(state);
    try {
      const {
        list,
        removeOriginal,
        restoreOriginal,
        openOriginal,
        openDefault,
        requestedOriginals,
        writeText,
      } = fixture;
      const user = userEvent.setup({ delay: null });
      const thumbnail = await within(list).findByRole("img", { name: "First" });
      removeOriginal(firstPath);
      await user.click(
        control === "caption"
          ? within(list).getByRole("link", { name: reportLabel("First again") })
          : thumbnail,
      );
      await screen.findByRole("button", { name: appI18n.t("app.retry") });
      expect(requestedOriginals().map(({ path }) => path)).toEqual([firstPath]);
      expect(openOriginal).not.toHaveBeenCalled();
      const sidebar = screen.getByRole("complementary");
      const selectedLabel = control === "caption" ? "First again" : "First";
      const editor = screen.getByRole("textbox");
      await user.type(editor, "Check the latest revision");
      await user.click(await screenshotFileAction(user, sidebar, appI18n.t("chat.screenshot.copyPath")));
      expect(writeText).toHaveBeenCalledWith(firstPath);
      await user.click(within(sidebar).getByRole("button", { name: "Second" }));
      expect(await within(sidebar).findByRole("img", { name: "Second" })).toBeVisible();
      await user.click(within(sidebar).getByRole("button", { name: selectedLabel }));
      expect(await within(sidebar).findByRole("button", { name: appI18n.t("app.retry") })).toBeVisible();
      await user.click(within(sidebar).getByRole("button", { name: appI18n.t("app.close") }));
      await waitFor(() => expect(sidebar).not.toBeInTheDocument());
      await user.click(
        control === "caption"
          ? within(list).getByRole("link", { name: reportLabel("First again") })
          : thumbnail,
      );
      const activeRetry = await screen.findByRole("button", { name: appI18n.t("app.retry") });
      const beforeRetry = requestedOriginals().length;
      restoreOriginal(firstPath);
      await user.click(activeRetry);
      await waitFor(() => {
        expect(
          requestedOriginals()
            .slice(beforeRetry)
            .map(({ path }) => path),
        ).toEqual([firstPath]);
        expect(openOriginal.mock.calls.at(-1)?.[0]).toEqual({
          kind: "server",
          url: expectedOriginalUrl(firstPath),
        });
      });
      expect(
        await within(screen.getByRole("complementary")).findByRole("img", { name: selectedLabel }),
      ).toBeVisible();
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

it.each(["live", "committed"] as const)(
  "requests a fresh original source on explicit Retry after an expired HTTP grant in a %s report",
  async (state) => {
    const fixture = await mountReport(state, undefined, { issueDistinctOriginalUrls: true });
    try {
      const { list, openOriginal, openDefault, requestedOriginals, originalUrl } = fixture;
      const expired: NativeScreenshotFailure = {
        kind: "server_failure",
        status: 403,
        body: Array.from(
          encode(
            ScreenshotFailureSchema,
            create(ScreenshotFailureSchema, { kind: ScreenshotFailureKind.ACCESS_DENIED }),
          ),
        ),
      };
      openOriginal.mockRejectedValueOnce(expired);
      const user = userEvent.setup({ delay: null });
      const thumbnail = await within(list).findByRole("img", { name: "First" });
      await user.click(thumbnail);
      const viewer = await screen.findByRole("complementary");
      const retry = await within(viewer).findByRole("button", { name: appI18n.t("app.retry") });
      expect(within(viewer).queryByRole("img", { name: "First" })).not.toBeInTheDocument();
      expect(requestedOriginals()).toHaveLength(1);
      expect(openOriginal.mock.calls.map(([source]) => source)).toEqual([
        { kind: "server", url: originalUrl(firstPath, 1) },
      ]);
      await user.click(retry);
      expect(await within(viewer).findByRole("img", { name: "First" })).toBeVisible();
      expect(within(viewer).queryByRole("button", { name: appI18n.t("app.retry") })).not.toBeInTheDocument();
      const request = [firstPath, { case: "sessionId" as const, value: target.sessionID }];
      expect(requestedOriginals().map(({ path, sessionId }) => [path, sessionId?.value])).toEqual([
        request,
        request,
      ]);
      expect(openOriginal.mock.calls.map(([source]) => source)).toEqual([
        { kind: "server", url: originalUrl(firstPath, 1) },
        { kind: "server", url: originalUrl(firstPath, 2) },
      ]);
      expect(openDefault).not.toHaveBeenCalled();
    } finally {
      fixture.dispose();
    }
  },
);

it("recognizes the final plain screenshot path when commit completes the line", async () => {
  const fixture = await mountReport("live");
  try {
    const finalPath = "/work/agent/capture à.PNG";
    await fixture.append(`\r\n\r\n${finalPath}`, 3);
    expect(fixture.requestedThumbnails().map(({ path }) => path)).not.toContain(finalPath);
    await fixture.commit(`${report}\r\n\r\n${finalPath}`, 4);
    expect(await within(fixture.list).findByText(finalPath)).toBeVisible();
    await waitFor(() => {
      expect(fixture.requestedThumbnails().map(({ path }) => path)).toContain(finalPath);
    });
    expect(fixture.requestedOriginals()).toHaveLength(0);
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

it.each(
  (["live", "committed"] as const).flatMap((state) =>
    (
      [
        {
          syntax: "windows",
          platform: "macos",
          plain: "C:\\work\\Épreuve%20.PNG",
          href: "file:///C:/work/detail%2520nouveau.Jpeg",
          decoded: ["C:\\work\\detail%20nouveau.Jpeg", "C:/work/detail%20nouveau.Jpeg"],
          other: "/work/client-only.png",
        },
        {
          syntax: "posix",
          platform: "windows",
          plain: "/work/Épreuve%20.PNG",
          href: "file:///work/detail%2520nouveau.Jpeg",
          decoded: ["/work/detail%20nouveau.Jpeg"],
          other: "C:\\work\\client-only.png",
        },
      ] as const
    ).map((paths) => ({ state, ...paths })),
  ),
)("uses server path syntax in a $state report on $platform", async (input) => {
  const { state, platform, syntax, plain, href, decoded, other } = input;
  const fixture = await mountReport(state, undefined, {
    platform,
    transcriptHandshake: { syntax, rootId: "09792206a1970a7d" },
    text: `${plain}\r\n\r\n[First](${href})\r\n\r\n${other}\r\n\r\n[Ordinary](/notes.txt)\r\n`,
  });
  try {
    const user = userEvent.setup({ delay: null });
    const caption = within(fixture.list).getByRole("link", { name: reportLabel("First") });
    await user.click(caption);
    await waitFor(() => {
      expect(fixture.openDefault).not.toHaveBeenCalled();
      expect(fixture.requestedOriginals()).toHaveLength(1);
      expect(fixture.openOriginal).toHaveBeenCalledTimes(1);
    });
    const [original] = fixture.requestedOriginals();
    if (original === undefined) throw new Error("Missing server original request");
    const acceptedPaths: readonly string[] = decoded;
    expect(acceptedPaths).toContain(original.path);
    expect(original.sessionId?.value).toEqual({ case: "sessionId", value: target.sessionID });
    await waitFor(() => {
      expect(new Set(fixture.requestedThumbnails().map(({ path }) => path))).toEqual(
        new Set([plain, original.path]),
      );
    });
    expect(fixture.openOriginal.mock.calls[0]?.[0]).toEqual({
      kind: "server",
      url: fixture.originalUrl(original.path),
    });
  } finally {
    fixture.dispose();
  }
});

it.each(
  (["live", "committed"] as const).flatMap((state) =>
    (
      [
        { kind: "selected", path: "/Users/test/Downloads/review.png" },
        { kind: "canceled" },
        { kind: "failed", failure: { kind: "dialog_failure" } },
      ] as const
    ).map((destination) => ({ state, destination, choice: destination.kind })),
  ),
)(
  "handles $choice in the native save dialog for a $state server screenshot",
  async ({ state, destination }) => {
    const fixture = await mountReport(state);
    try {
      const { list, requestedCopies: copyRequests, selectSaveDestination, saveCopy } = fixture;
      const dialog = deferred<NativeScreenshotSaveDestination>();
      const copyResolution = deferred<null>();
      selectSaveDestination.mockReturnValueOnce(dialog.promise);
      fixture.holdCopyResolution(copyResolution.promise);
      const user = userEvent.setup({ delay: null });
      await user.click(within(list).getByRole("link", { name: reportLabel("First") }));
      await waitFor(() => {
        expect(fixture.openOriginal.mock.calls[0]?.[0]).toEqual({
          kind: "server",
          url: fixture.originalUrl(firstPath),
        });
      });
      const viewer = screen.getByRole("complementary");
      expect(copyRequests()).toEqual([]);
      await user.click(await screenshotFileAction(user, viewer, appI18n.t("speech.saveCopy")));
      await waitFor(() => {
        expect(selectSaveDestination).toHaveBeenCalledTimes(1);
      });
      expect(selectSaveDestination.mock.calls[0]?.[0].suggestedFilename).toBe("file é.png");
      expect(copyRequests()).toEqual([]);
      expect(saveCopy).not.toHaveBeenCalled();
      await act(async () => {
        dialog.resolve(destination);
      });
      if (destination.kind === "selected") {
        await waitFor(() => {
          expect(copyRequests().map(({ path, sessionId }) => [path, sessionId?.value])).toEqual([
            [firstPath, { case: "sessionId", value: target.sessionID }],
          ]);
        });
        expect(saveCopy).not.toHaveBeenCalled();
        await act(async () => {
          copyResolution.resolve(null);
        });
        await waitFor(() => {
          expect(saveCopy).toHaveBeenCalledTimes(1);
          expect(copyRequests()).toHaveLength(1);
          expect(saveCopy.mock.calls[0]?.slice(0, 2)).toEqual([
            { kind: "server", url: fixture.copyUrl(firstPath) },
            destination.path,
          ]);
        });
      } else {
        expect(copyRequests()).toEqual([]);
        expect(saveCopy).not.toHaveBeenCalled();
      }
      const editor = screen.getByRole("textbox");
      await user.type(editor, "Use the original in the next review");
      expect(editor).toHaveValue("Use the original in the next review");
    } finally {
      fixture.dispose();
    }
  },
);

it.each([
  { state: "live", reply: "unconfirmed" },
  { state: "committed", reply: "unconfirmed" },
  { state: "committed", reply: "uncorrelated" },
  { state: "committed", reply: "invalid-result" },
  { state: "live", reply: "access-denied" },
  { state: "committed", reply: "access-denied" },
  { state: "committed", reply: "confirmed" },
] as const)(
  "uses the $reply proof outcome for a $state screenshot on a loopback connection",
  async ({ state, reply }) => {
    const rootId = "09792206a1970a7d";
    const socketPath = `/tmp/kent-501/kent/rpc/${rootId}/rpc.sock`;
    const fixture = await mountReport(state, undefined, {
      tunnel: { resolveHandshake: { syntax: "posix", rootId }, socketPath },
    });
    try {
      const { list, openOriginal, exchangeLocalProof, inspectOrActLocally, openDefault } = fixture;
      if (reply !== "unconfirmed") {
        exchangeLocalProof.mockImplementation(async (request) => screenshotProofReply(request, reply));
      }
      if (reply === "confirmed") inspectOrActLocally.mockResolvedValue({ kind: "confirmed" });
      const user = userEvent.setup({ delay: null });
      await user.click(within(list).getByRole("link", { name: reportLabel("First") }));
      await waitFor(() => {
        expect(openOriginal.mock.calls[0]?.[0]).toEqual({
          kind: "server",
          url: fixture.originalUrl(firstPath),
        });
      });
      const viewer = screen.getByRole("complementary");
      const openLabel = appI18n.t("chat.screenshot.openInApp");
      const revealLabel = appI18n.t("speech.reveal");
      const actionLabel = reply === "confirmed" ? openLabel : appI18n.t("speech.saveCopy");
      expect(await screenshotFileAction(user, viewer, actionLabel)).toBeVisible();
      await waitFor(() => {
        expect(exchangeLocalProof).toHaveBeenCalled();
        for (const [request] of exchangeLocalProof.mock.calls) {
          expect([request.rootId, request.socketPath]).toEqual([rootId, socketPath]);
        }
      });
      if (reply === "confirmed") {
        const source = { path: firstPath, identity: screenshotFileIdentity };
        for (const [label, expectedAction] of [
          [openLabel, "open"],
          [revealLabel, "reveal"],
        ] as const) {
          const before = exchangeLocalProof.mock.calls.length;
          await user.click(await screenshotFileAction(user, viewer, label));
          await waitFor(() => {
            expect(exchangeLocalProof.mock.calls.length).toBeGreaterThan(before);
            expect(inspectOrActLocally.mock.calls.map(([target, action]) => [target, action])).toContainEqual(
              [source, expectedAction],
            );
          });
        }
      } else {
        for (const label of [openLabel, revealLabel]) {
          const control =
            within(viewer).queryByRole("button", { name: label }) ??
            screen.queryByRole("menuitem", { name: label });
          if (control !== null && control.getAttribute("aria-disabled") !== "true") {
            expect(control).toBeDisabled();
          }
        }
        expect(inspectOrActLocally).not.toHaveBeenCalled();
      }
      expect(openDefault).not.toHaveBeenCalled();
    } finally {
      fixture.dispose();
    }
  },
);

async function screenshotFileAction(
  user: ReturnType<typeof userEvent.setup>,
  viewer: HTMLElement,
  name: string,
) {
  const direct = within(viewer).queryByRole("button", { name });
  if (direct !== null) return direct;
  const trigger = within(viewer)
    .getAllByRole("button")
    .find((button) => button.getAttribute("aria-haspopup") === "menu");
  if (trigger === undefined) throw new Error("The screenshot viewer has no file actions");
  if (trigger.getAttribute("aria-expanded") !== "true") await user.click(trigger);
  return screen.findByRole("menuitem", { name });
}

async function mountReport(
  state: "live" | "committed",
  configure?: (fixture: ReturnType<typeof mountRemoteScreenshotSession>) => void,
  options: Parameters<typeof mountRemoteScreenshotSession>[2] & Readonly<{ text?: string }> = {},
) {
  const text = options.text ?? report;
  const streamStart = options.text === undefined ? initialPart : "";
  const geometry = installVirtualizedScrollGeometry(600);
  const fixture = mountRemoteScreenshotSession(MeasuredScreenshotSidebar, undefined, options);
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
      handler.onOpen?.();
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
                    Text: streamStart,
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
          payload: { ...selection, Phase: "commentary", Delta: text.slice(streamStart.length) },
        });
      } else {
        handler.onEvent(committedReport(text, 2));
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
    const commit = async (text: string, sequence: number) => {
      await act(async () => {
        handler.onEvent(committedReport(text, sequence));
      });
    };
    return { list, ...native, dispose, append, commit };
  } catch (error) {
    dispose();
    throw error;
  }
}

function committedReport(text: string, sequence: number): ChatTranscriptMessage {
  return {
    sequence,
    kind: "committed_row",
    payload: {
      ...row(sequence),
      Kind: "assistant",
      User: null,
      Assistant: {
        ...selection,
        Phase: "final_answer",
        Text: text,
        CondensedText: "",
        committed_at_unix_ms: null,
      },
    },
  };
}

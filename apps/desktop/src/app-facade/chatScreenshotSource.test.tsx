import { RegistryProvider, useAtomSet, useAtomValue } from "@effect/atom-react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "bun:test";
import type { ReactNode } from "react";

import type { ChatTranscriptMessage } from "@/api";
import {
  hydration,
  mainViewRead,
  runtimeHost,
  target,
  transcriptSource,
  type ChatTranscriptHandler,
} from "@/test-support/chat-runtime";
import { page, row } from "@/test-support/transcript-window";
import type { ChatRuntimeApi } from "./chatRuntime";
import { useChatRuntimeOwner, useChatRuntimeSnapshot } from "./chatRuntimeHooks";
import { ChatRuntimeProvider } from "./chatRuntimeProvider";

const selection = {
  StepID: "323e4567-e89b-42d3-a456-426614174000",
  StreamID: "report",
};
const draftText = "[First](/work/first.png)";
const terminal = {
  "commit with selection": commit(`${draftText}\n\n[Second](/work/second.jpg)`),
  "commit with replacement": commit("[Replacement](/work/third.webp)"),
  abort: {
    sequence: 4,
    kind: "assistant_stream_abort",
    payload: { ...selection, Reason: "interrupted" },
  },
} as const satisfies Record<string, ChatTranscriptMessage>;

for (const [scenario, event] of Object.entries(terminal)) {
  it(`observes ${scenario} for the selected report after the history viewport leaves the live tail`, async () => {
    const tail = row(30);
    const older = row(20);
    const oldest = row(10);
    const handlers: ChatTranscriptHandler[] = [];
    const getTranscriptPage = vi.fn<ChatRuntimeApi["getTranscriptPage"]>();
    getTranscriptPage.mockImplementation(async (_target, cursor) => {
      if (cursor === undefined) return { ...page([tail], 300), sessionID: target.sessionID };
      if (cursor.direction === "older" && cursor.value === 300)
        return { ...page([older], 200, 300), sessionID: target.sessionID };
      if (cursor.direction === "older" && cursor.value === 200)
        return { ...page([oldest], null, 200), sessionID: target.sessionID };
      throw new Error("Unexpected transcript page read");
    });
    const api = {
      chat: {
        getMainView: vi.fn().mockResolvedValue(mainViewRead()),
        getTranscriptPage,
        subscribeTranscript: () =>
          transcriptSource((handler) => {
            handlers.push(handler);
            return { close: () => undefined };
          }),
      },
    };
    const query = new QueryClient();
    const host = runtimeHost();
    const view = renderHook(
      () => {
        const owner = useChatRuntimeOwner();
        return {
          select: useAtomSet(owner.transcript.selectScreenshotSource),
          source: useAtomValue(owner.transcript.screenshotSource),
          dispatch: useAtomSet(owner.transcript.dispatch),
          window: useChatRuntimeSnapshot().transcript,
        };
      },
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <RegistryProvider>
            <QueryClientProvider client={query}>
              <ChatRuntimeProvider api={api} target={target} host={host}>
                {children}
              </ChatRuntimeProvider>
            </QueryClientProvider>
          </RegistryProvider>
        ),
      },
    );
    await waitFor(() => {
      expect(view.result.current.window.opening.kind).toBe("ready");
      expect(handlers).toHaveLength(1);
    });
    const [handler] = handlers;
    if (handler === undefined) throw new Error("Expected an attached transcript observer");
    await act(async () => {
      handler.onEvent({
        kind: "hydration",
        sequence: 1,
        payload: {
          ...hydration(),
          TailSegment: { Entries: [tail], OlderCursor: 300, HasMoreAbove: true },
        },
      });
      handler.onEvent({
        kind: "assistant_delta",
        sequence: 2,
        payload: { ...selection, Phase: "commentary", Delta: draftText },
      });
    });
    await waitFor(() => {
      const { items } = view.result.current.window;
      expect(items.some((item) => item.kind === "assistant" && item.state === "live")).toBe(true);
    });
    act(() => {
      view.result.current.select(selection);
    });
    await waitFor(() => {
      expect(view.result.current.source).toMatchObject({
        kind: "live",
        item: { value: { ...selection, Text: draftText } },
      });
    });
    for (const sequence of [20, 10]) {
      act(() => {
        view.result.current.dispatch({ kind: "edge-visit", direction: "older", older: true, newer: true });
      });
      await waitFor(() => {
        expect(visibleCommittedSequences()).toContain(sequence);
      });
    }
    act(() => {
      view.result.current.dispatch({
        kind: "history-viewport",
        edges: { older: false, newer: false },
        rows: [oldest, older],
      });
    });
    await waitFor(() => {
      expect(visibleCommittedSequences()).toEqual([10, 20]);
      expect(view.result.current.window).toMatchObject({
        showsLive: false,
        newer: { kind: "idle", cursor: 300 },
      });
      expect(view.result.current.source?.kind).toBe("live");
    });
    await act(async () => {
      handler.onEvent({
        sequence: 3,
        kind: "assistant_stream_abort",
        payload: { ...selection, StreamID: "unrelated-report", Reason: "interrupted" },
      });
    });
    expect(view.result.current.source?.kind).toBe("live");
    await act(async () => {
      handler.onEvent(event);
    });
    await waitFor(() => {
      if (event.kind === "committed_row") {
        expect(view.result.current.source).toMatchObject({
          kind: "committed",
          item: { row: { Locator: event.payload.Locator }, value: event.payload.Assistant },
        });
      } else {
        expect(view.result.current.source).toEqual({ kind: "withdrawn" });
      }
    });
    expect(visibleCommittedSequences()).toEqual([10, 20]);
    expect(getTranscriptPage).toHaveBeenCalledTimes(3);

    function visibleCommittedSequences() {
      return view.result.current.window.items.flatMap((item) =>
        "row" in item ? [item.row.Locator.event_sequence] : [],
      );
    }
  });
}

function commit(text: string) {
  return {
    sequence: 4,
    kind: "committed_row",
    payload: {
      ...row(40),
      Kind: "assistant",
      User: null,
      Assistant: {
        ...selection,
        Phase: "commentary",
        Text: text,
        CondensedText: "",
        committed_at_unix_ms: null,
      },
    },
  } as const satisfies ChatTranscriptMessage;
}

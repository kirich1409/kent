import { describe, expect, it } from "bun:test";
import { fromJson } from "@bufbuild/protobuf";
import { create, decode, encode, type DescMessage } from "@app/server-api-contract";
import {
  ChatService,
  InputAcceptedSchema,
  InputAdmissionDisposition,
} from "@app/server-api-contract/gen/kent/api/chat/chat_pb";
import { FakeRpcTransport, unexpectedProjectOverflow } from "@/test-support/api";
import { ApiClient } from "./client";
import { pendingWorkItemIDFromProto } from "./pendingWork";

const sessionID = "123e4567-e89b-42d3-a456-426614174000";
const queueItemID = pendingWorkItemIDFromProto("223e4567-e89b-42d3-a456-426614174000");
const target = { kind: "session", projectID: "project-1", sessionID } as const;

async function admit(disposition: number, text = "continue", lane: "steer" | "queue" = "steer") {
  const method = ChatService.method[lane];
  const accepted = fromJson(InputAcceptedSchema, {
    queueItem: { id: queueItemID.toJSONValue() },
    disposition,
  });
  const transport = new FakeRpcTransport([
    {
      descriptor: method,
      result: create(method.output, {
        outcome: {
          case: "success",
          value: {
            session: { sessionId: sessionID },
            outcome: {
              case: "accepted",
              value: accepted,
            },
          },
        },
      }),
    },
  ]);
  const result = await new ApiClient(transport, unexpectedProjectOverflow).chat[lane](
    target,
    { kind: "text", text },
    queueItemID,
  );
  const [call] = transport.descriptorCalls;
  if (call === undefined) throw new Error("Chat did not submit the RPC");
  return { result, input: decode(method.input, encode<DescMessage>(method.input, call.request)) };
}

describe("Desktop Chat admission disposition", () => {
  it.each([
    [InputAdmissionDisposition.STARTED_TURN, "started_turn"],
    [InputAdmissionDisposition.PENDING_STEER, "pending_steer"],
    [InputAdmissionDisposition.PENDING_QUEUE, "pending_queue"],
  ] as const)("decodes %s as %s", async (wireDisposition, disposition) => {
    const { result } = await admit(wireDisposition);
    expect(result.outcome).toMatchObject({ kind: "accepted", disposition, queueItemID });
  });

  it.each([InputAdmissionDisposition.UNSPECIFIED, 99])(
    "rejects missing or unknown disposition %s",
    async (disposition) => {
      const rejected = await admit(disposition).then(
        () => {
          throw new Error("Expected an unknown disposition to be rejected.");
        },
        (error: unknown) => error,
      );
      expect(rejected).toBeInstanceOf(Error);
    },
  );

  it.each([
    ["steer", InputAdmissionDisposition.STARTED_TURN],
    ["steer", InputAdmissionDisposition.PENDING_STEER],
    ["queue", InputAdmissionDisposition.PENDING_QUEUE],
  ] as const)("sends the screenshot path in the text arm of %s (%s)", async (lane, disposition) => {
    const report = "Check /tmp/capture à.png\nCompare /tmp/capture après.webp";
    const { input } = await admit(disposition, report, lane);
    expect(input.activation.input).toEqual({ case: "text", value: report });
  });
});

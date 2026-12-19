import { create, encode, encodeEnvelope, operationName } from "@app/server-api-contract";
import {
  ConnectionService,
  PathSyntax,
} from "@app/server-api-contract/gen/kent/api/connection/connection_pb";
import { ReadService } from "@app/server-api-contract/gen/kent/api/session/session_pb";
import { expect, it } from "bun:test";

import { completeDescriptorResponse, decodeDescriptorResponse } from "./descriptorRpc";
import { ContractError, TransportError } from "./errors";
import { observeHandshake, protocolVersion } from "./rpcSocket";

it.each([
  [PathSyntax.POSIX, "posix"],
  [PathSyntax.WINDOWS, "windows"],
] as const)("reads filename syntax %s from the connected server's handshake", (syntax, expected) => {
  const method = ConnectionService.method.handshake;
  const persistenceRootId = "09792206a1970a7d";
  const reply = create(method.output, {
    outcome: {
      case: "success",
      value: {
        identity: {
          protocolVersion,
          serverId: "kent:83",
          pid: 83,
          persistenceRootId,
          pathSyntax: syntax,
        },
      },
    },
  });
  const response = resultFrame(operationName(method), "handshake", encode(method.output, reply));
  const handshake = completeDescriptorResponse(method, "handshake", response);
  expect(observeHandshake(handshake, persistenceRootId)).toEqual({ persistenceRootId, pathSyntax: expected });
});

it("preserves both words of a confirmed screenshot identity across the binary response", () => {
  const method = ReadService.method.verifyScreenshotLocalAccess;
  const fileIdentity = {
    device: { high: 0xfedcba98, low: 0x7ffffff1 },
    inode: { high: 0x00200000, low: 0x00000001 },
  };
  const encoded = encode(
    method.output,
    create(method.output, {
      outcome: { case: "success", value: { fileIdentity } },
    }),
  );
  const response = resultFrame(operationName(method), "verify-screenshot", encoded);
  const verified = completeDescriptorResponse(method, "verify-screenshot", response);
  expect(verified.outcome).toMatchObject({ case: "success", value: { fileIdentity } });
  expect(() => completeDescriptorResponse(method, "another-screenshot", response)).toThrow(TransportError);
  expect(() =>
    completeDescriptorResponse(
      method,
      "verify-screenshot",
      resultFrame(operationName(method), "verify-screenshot", Uint8Array.of(0x0a, 0x01)),
    ),
  ).toThrow(ContractError);
});

function resultFrame(operation: string, correlation: string, payload: Uint8Array) {
  return decodeDescriptorResponse(
    encodeEnvelope({ frame: { case: "result", value: { operation, correlation, payload } } }),
  );
}

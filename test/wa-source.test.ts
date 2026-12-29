import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { applyReadOnlyGuards } from "../src/wa-source.js";

describe("wa-source read-only guards", () => {
  it("blocks sendMessage, readMessages, sendPresenceUpdate, and relayMessage", async () => {
    const mockSock = {
      sendMessage: async () => "sent",
      readMessages: async () => "read",
      sendPresenceUpdate: async () => "presence",
      relayMessage: async () => "relayed",
    };

    applyReadOnlyGuards(mockSock);

    for (const method of [
      "sendMessage",
      "readMessages",
      "sendPresenceUpdate",
      "relayMessage",
    ] as const) {
      await assert.rejects(
        () => mockSock[method](),
        /READ_ONLY_MODE: outbound action blocked/,
        `${method} must throw READ_ONLY_MODE`,
      );
    }
  });

  it("prevents reassigning blocked methods", () => {
    const mockSock: Record<string, unknown> = {
      sendMessage: async () => "sent",
      readMessages: async () => "read",
      sendPresenceUpdate: async () => "presence",
      relayMessage: async () => "relayed",
    };

    applyReadOnlyGuards(mockSock);

    assert.throws(() => {
      mockSock.sendMessage = async () => "bypass";
    }, TypeError);
  });
});

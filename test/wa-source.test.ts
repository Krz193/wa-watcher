import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { annotateDirectTag, applyReadOnlyGuards } from "../src/wa-source.js";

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

  it("annotates direct mentions and replies matching owner phone JID or LID", () => {
    const selfJids = ["628123456789:12@s.whatsapp.net", "243843278586083:1@lid"];

    // @mention via LID (normalized without device suffix)
    const mentioned = annotateDirectTag(
      "@243843278586083 tolong cek web ini",
      {
        extendedTextMessage: {
          text: "@243843278586083 tolong cek web ini",
          contextInfo: { mentionedJid: ["243843278586083@lid"] },
        },
      },
      selfJids,
    );
    assert.equal(mentioned, "[TAG_SAYA] @243843278586083 tolong cek web ini");

    // Reply + mention via phone JID on image caption
    const repliedAndTagged = annotateDirectTag(
      "[Gambar] ini masih kepotong",
      {
        imageMessage: {
          caption: "ini masih kepotong",
          contextInfo: {
            mentionedJid: ["628123456789@s.whatsapp.net"],
            participant: "628123456789@s.whatsapp.net",
          },
        },
      },
      selfJids,
    );
    assert.equal(repliedAndTagged, "[TAG_SAYA] [REPLY_SAYA] [Gambar] ini masih kepotong");

    // Mention of another user leaves text unchanged
    const other = annotateDirectTag(
      "@628999999999 cek ya",
      {
        extendedTextMessage: {
          text: "@628999999999 cek ya",
          contextInfo: { mentionedJid: ["628999999999@s.whatsapp.net"] },
        },
      },
      selfJids,
    );
    assert.equal(other, "@628999999999 cek ya");
  });
});

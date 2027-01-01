import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { Store } from "../src/store.js";
import type { IncomingMessage } from "../src/types.js";

function makeMsg(overrides: Partial<IncomingMessage>): IncomingMessage {
  return {
    id: "m1",
    chatId: "chat@g.us",
    chatName: "Tim Kerja",
    senderId: "u1@s.whatsapp.net",
    senderName: "Budi",
    fromMe: false,
    timestamp: 1_700_000_000_000,
    text: "halo",
    ...overrides,
  };
}

describe("Store", () => {
  let store: Store | undefined;

  afterEach(() => {
    store?.close();
    store = undefined;
  });

  it("returns last N messages in chronological order (oldest -> newest)", () => {
    store = new Store(":memory:");
    for (let i = 1; i <= 5; i++) {
      store.saveIncomingMessage(
        makeMsg({
          id: `m${i}`,
          timestamp: 1_700_000_000_000 + i * 1000,
          text: `pesan ${i}`,
        }),
      );
    }

    const recent = store.getRecentMessages("chat@g.us", 3);
    assert.deepEqual(
      recent.map((m) => m.text),
      ["pesan 3", "pesan 4", "pesan 5"],
    );
  });

  it("never stores image buffers in SQLite and allows updating placeholder with image_note", () => {
    store = new Store(":memory:");
    const secretImageBytes = Buffer.from("RAW_PNG_BINARY_SECRET_DATA");

    store.saveIncomingMessage(
      makeMsg({
        id: "img1",
        text: "[Gambar] ini error kenapa?",
        mediaType: "image",
        image: { buffer: secretImageBytes, mimeType: "image/png" },
      }),
    );

    const [saved] = store.getRecentMessages("chat@g.us", 5);
    assert.ok(saved);
    assert.equal(saved.text, "[Gambar] ini error kenapa?");
    assert.equal(JSON.stringify(saved).includes("RAW_PNG_BINARY_SECRET_DATA"), false);

    store.updateMessageText("img1", "chat@g.us", "[Gambar: Error 500 di /api/login] ini error kenapa?");
    const [updated] = store.getRecentMessages("chat@g.us", 5);
    assert.equal(updated?.text, "[Gambar: Error 500 di /api/login] ini error kenapa?");
  });

  it("queues, clears on user reply, and marks digest items sent", () => {
    store = new Store(":memory:");
    const id1 = store.enqueueDigest({
      chatId: "c1@g.us",
      chatName: "Grup 1",
      senderName: "Ani",
      urgency: "normal",
      needsReply: true,
      summary: "Minta jadwal deploy",
      suggestedAction: "Konfirmasi jadwal sore",
      replyDraft: "Siap, deploy jam 16.00 WITA ya.",
      needsManualCheck: false,
      messageTimestamp: 1_700_000_000_000,
    });
    const id2 = store.enqueueDigest({
      chatId: "c2@g.us",
      chatName: "Grup 2",
      senderName: "Budi",
      urgency: "normal",
      needsReply: false,
      summary: "Info update staging",
      needsManualCheck: false,
      messageTimestamp: 1_700_000_001_000,
    });

    assert.equal(store.getPendingDigest().length, 2);
    assert.equal(store.clearPendingDigestForChat("c1@g.us"), 1);

    const remaining = store.getPendingDigest();
    assert.deepEqual(
      remaining.map((item) => item.id),
      [id2],
    );

    store.markDigestSent([id2]);
    assert.equal(store.getPendingDigest().length, 0);
    assert.notEqual(id1, id2);
  });

  it("prunes messages older than retentionDays and beyond maxPerChat", () => {
    store = new Store(":memory:");
    const now = 1_700_000_000_000;
    const dayMs = 24 * 60 * 60 * 1000;

    store.saveIncomingMessage(makeMsg({ id: "old", timestamp: now - 8 * dayMs, text: "lama" }));
    for (let i = 1; i <= 5; i++) {
      store.saveIncomingMessage(makeMsg({ id: `n${i}`, timestamp: now - (6 - i) * 1000, text: `baru ${i}` }));
    }

    store.prune(3, 7, now);
    const kept = store.getRecentMessages("chat@g.us", 10);
    assert.deepEqual(
      kept.map((m) => m.id),
      ["n3", "n4", "n5"],
    );
  });

  it("tracks, matches altChatId, expires, deletes, and prunes follow-ups", () => {
    store = new Store(":memory:");
    const now = 1_700_000_000_000;
    const dayMs = 24 * 60 * 60 * 1000;

    store.upsertFollowUp(
      {
        chatId: "client@lid",
        altChatId: "628111222333@s.whatsapp.net",
        chatName: "Klien Domain",
        expiresAt: now + 14 * dayMs,
      },
      now,
    );
    store.upsertFollowUp(
      {
        chatId: "expired@s.whatsapp.net",
        chatName: "Klien Lama",
        expiresAt: now - 1000,
      },
      now,
    );

    assert.equal(store.getActiveFollowUp("client@lid", undefined, now)?.chatName, "Klien Domain");
    assert.equal(
      store.getActiveFollowUp("other@lid", "628111222333@s.whatsapp.net", now)?.chatId,
      "client@lid",
    );
    assert.equal(store.getActiveFollowUp("expired@s.whatsapp.net", undefined, now), null);

    store.prune(50, 7, now);
    assert.equal(store.getActiveFollowUp("client@lid", undefined, now)?.chatName, "Klien Domain");

    assert.equal(store.deleteFollowUp("client@lid"), 1);
    assert.equal(store.getActiveFollowUp("client@lid", undefined, now), null);
  });

  it("creates, retrieves, and prunes antigravity handoffs", () => {
    store = new Store(":memory:");
    const now = 1_700_000_000_000;
    const dayMs = 24 * 60 * 60 * 1000;

    const oldId = store.createHandoff(
      {
        chatId: "old@g.us",
        chatName: "Grup Lama",
        senderName: "Ani",
        summary: "Sync lama",
        promptText: "Prompt lama",
      },
      now - 8 * dayMs,
    );
    const freshId = store.createHandoff(
      {
        chatId: "new@g.us",
        chatName: "Villa Mawar System Only",
        senderName: "Dina",
        summary: "Harga tidak sinkron",
        suggestedAction: "Cek mapping rate plan",
        checkFocus: "Villa Mawar, Deluxe Room",
        promptText: "Crosscheck Bedshero PMS",
      },
      now - 1000,
    );

    const fetched = store.getHandoff(freshId);
    assert.ok(fetched);
    assert.equal(fetched.status, "saved");
    assert.equal(fetched.checkFocus, "Villa Mawar, Deluxe Room");
    assert.equal(fetched.promptText, "Crosscheck Bedshero PMS");
    assert.equal(fetched.pickedAt, undefined);

    store.prune(50, 7, now);
    assert.equal(store.getHandoff(oldId), null);
    assert.ok(store.getHandoff(freshId));
  });
});

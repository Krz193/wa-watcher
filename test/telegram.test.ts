import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TelegramNotifier } from "../src/telegram.js";
import type { DigestItem } from "../src/types.js";

function makeItem(idx: number, summary = "Ringkasan"): DigestItem {
  return {
    id: idx,
    chatId: `c${idx}@g.us`,
    chatName: `Grup <${idx}>`,
    senderName: "Budi & Ani",
    urgency: "normal",
    needsReply: true,
    summary,
    suggestedAction: "Cek log <auth>",
    replyDraft: "Siap, dicek <sekarang> & kabari lagi.",
    needsManualCheck: false,
    messageTimestamp: Date.parse("2026-12-28T09:30:00+08:00"),
    createdAt: Date.parse("2026-12-28T09:31:00+08:00"),
  };
}

describe("TelegramNotifier", () => {
  it("escapes HTML and wraps replyDraft in <code> for tap-to-copy", async () => {
    const sent: Array<{ text: string; parse_mode: string }> = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      sent.push(JSON.parse(String(init?.body)) as { text: string; parse_mode: string });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const notifier = new TelegramNotifier({
      botToken: "tok",
      chatId: "123",
      timezone: "Asia/Makassar",
      fetchFn: mockFetch,
    });

    await notifier.sendUrgent(makeItem(1));
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.parse_mode, "HTML");
    assert.ok(sent[0]?.text.includes("Grup: <b>Grup &lt;1&gt;</b>"));
    assert.ok(sent[0]?.text.includes("Dari: Budi &amp; Ani"));
    assert.ok(sent[0]?.text.includes("<b>Ringkasan</b>"));
    assert.ok(sent[0]?.text.includes("<b>Solusi</b>"));
    assert.ok(sent[0]?.text.includes("<code>Siap, dicek &lt;sekarang&gt; &amp; kabari lagi.</code>"));
  });

  it("omits duplicate Grup label on 1-on-1 DM chats", async () => {
    const sent: string[] = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      sent.push((JSON.parse(String(init?.body)) as { text: string }).text);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const notifier = new TelegramNotifier({
      botToken: "tok",
      chatId: "123",
      timezone: "Asia/Makassar",
      fetchFn: mockFetch,
    });

    await notifier.sendUrgent({
      ...makeItem(1),
      chatId: "628123456@s.whatsapp.net",
      chatName: "Budi",
      senderName: "Budi",
    });

    assert.equal(sent[0]?.includes("Grup:"), false);
    assert.ok(sent[0]?.includes("Dari: <b>Budi</b>"));
  });

  it("chunks long digest messages under Telegram 4096-character limit", async () => {
    const sent: string[] = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { text: string };
      sent.push(body.text);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const notifier = new TelegramNotifier({
      botToken: "tok",
      chatId: "123",
      timezone: "Asia/Makassar",
      fetchFn: mockFetch,
    });

    const items = Array.from({ length: 20 }, (_, i) => makeItem(i + 1, "x".repeat(300)));
    await notifier.sendDigest(items);

    assert.ok(sent.length > 1);
    for (const chunk of sent) {
      assert.ok(chunk.length <= 4000);
    }
  });
});

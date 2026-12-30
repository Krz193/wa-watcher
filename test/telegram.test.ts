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

    await notifier.sendUrgent({ ...makeItem(1), chatType: "internal" });
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.parse_mode, "HTML");
    assert.ok(sent[0]?.text.includes("Grup: <b>Grup &lt;1&gt;</b> • Internal"));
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

  it("sends review prompt with inline whitelist buttons and enforces owner auth on callbacks", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const mockFetch: typeof fetch = async (url, init) => {
      calls.push({
        url: String(url),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const notifier = new TelegramNotifier({
      botToken: "tok",
      chatId: "999",
      timezone: "Asia/Makassar",
      fetchFn: mockFetch,
    });

    await notifier.sendReviewPrompt({
      chatId: "1203630001@g.us",
      chatName: "Grup Klien Baru",
      senderName: "Rina",
      snippet: "Kak ini cara ubah harga di bedshero gimana?",
      timestamp: Date.parse("2026-12-28T10:00:00+08:00"),
    });

    const markup = calls[0]?.body.reply_markup as {
      inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
    };
    assert.equal(markup.inline_keyboard[0]?.[0]?.callback_data, "wl:a:1203630001@g.us");
    assert.equal(markup.inline_keyboard[0]?.[1]?.callback_data, "wl:i:1203630001@g.us");
    assert.equal(markup.inline_keyboard[1]?.[0]?.callback_data, "wl:int:1203630001@g.us");

    // Unauthorized sender must be rejected without calling onAction.
    let actionCalled = false;
    const denied = await notifier.handleCallbackUpdate(
      {
        update_id: 1,
        callback_query: {
          id: "cb1",
          from: { id: "111" },
          data: "wl:a:1203630001@g.us",
        },
      },
      async () => {
        actionCalled = true;
        return "ok";
      },
    );
    assert.equal(denied, false);
    assert.equal(actionCalled, false);

    // Authorized owner triggers callback action and clears buttons.
    let captured: { action: string; chatId: string } | null = null;
    const allowed = await notifier.handleCallbackUpdate(
      {
        update_id: 2,
        callback_query: {
          id: "cb2",
          from: { id: "999" },
          data: "wl:a:1203630001@g.us",
          message: { message_id: 42, chat: { id: "999" }, text: "PERLU REVIEW" },
        },
      },
      async (action, chatId) => {
        captured = { action, chatId };
        return "✅ Ditambahkan ke whitelist";
      },
    );
    assert.equal(allowed, true);
    assert.deepEqual(captured, { action: "add", chatId: "1203630001@g.us" });
    assert.ok(calls.some((c) => c.url.endsWith("/editMessageText")));
  });

  it("sends follow-up alert with Selesai and Whitelist buttons and parses callbacks", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const mockFetch: typeof fetch = async (url, init) => {
      calls.push({
        url: String(url),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const notifier = new TelegramNotifier({
      botToken: "tok",
      chatId: "999",
      timezone: "Asia/Makassar",
      fetchFn: mockFetch,
    });

    await notifier.sendFollowUpAlert({
      ...makeItem(1),
      chatId: "628111222333@s.whatsapp.net",
      chatName: "Klien Domain",
      senderName: "Klien Domain",
      chatType: "followup",
    });

    assert.ok(String(calls[0]?.body.text).includes("FOLLOW-UP"));
    const markup = calls[0]?.body.reply_markup as {
      inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
    };
    assert.equal(markup.inline_keyboard[0]?.[0]?.callback_data, "fu:d:628111222333@s.whatsapp.net");
    assert.equal(markup.inline_keyboard[0]?.[1]?.callback_data, "fu:w:628111222333@s.whatsapp.net");

    let seenAction = "";
    const ok = await notifier.handleCallbackUpdate(
      {
        update_id: 3,
        callback_query: {
          id: "cb3",
          from: { id: "999" },
          data: "fu:d:628111222333@s.whatsapp.net",
          message: { message_id: 50, chat: { id: "999" }, text: "FOLLOW-UP" },
        },
      },
      async (action) => {
        seenAction = action;
        return "✅ Follow-up selesai";
      },
    );
    assert.equal(ok, true);
    assert.equal(seenAction, "followup_done");
  });
});

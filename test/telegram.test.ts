import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildBedsheroHandoffPrompt, TelegramNotifier } from "../src/telegram.js";
import type { DigestItem, StoredMessage } from "../src/types.js";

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

  it("attaches Bedshero Antigravity button on single alerts and replies with <pre> prompt without editing original", async () => {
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

    await notifier.sendWorkAlert({ ...makeItem(1), handoffId: 7 });
    await notifier.sendFollowUpAlert({ ...makeItem(2), chatType: "followup", handoffId: 8 });

    const workMarkup = calls[0]?.body.reply_markup as {
      inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
    };
    assert.equal(workMarkup.inline_keyboard.length, 1);
    assert.equal(workMarkup.inline_keyboard[0]?.[0]?.callback_data, "ag:7");

    const fuMarkup = calls[1]?.body.reply_markup as {
      inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
    };
    assert.equal(fuMarkup.inline_keyboard.length, 2);
    assert.equal(fuMarkup.inline_keyboard[0]?.[0]?.callback_data, "fu:d:c2@g.us");
    assert.equal(fuMarkup.inline_keyboard[1]?.[0]?.callback_data, "ag:8");

    // Unauthorized sender must be rejected.
    let handlerCalled = false;
    const denied = await notifier.handleCallbackUpdate(
      {
        update_id: 10,
        callback_query: {
          id: "cb10",
          from: { id: "111" },
          data: "ag:7",
        },
      },
      async () => "unused",
      async () => {
        handlerCalled = true;
        return "secret";
      },
    );
    assert.equal(denied, false);
    assert.equal(handlerCalled, false);

    // Authorized owner gets a reply with <pre> prompt and original alert is never edited.
    const callsBeforeReply = calls.length;
    const ok = await notifier.handleCallbackUpdate(
      {
        update_id: 11,
        callback_query: {
          id: "cb11",
          from: { id: "999" },
          data: "ag:7",
          message: { message_id: 77, chat: { id: "999" }, text: "KERJA" },
        },
      },
      async () => "unused",
      async (id) => (id === 7 ? "Crosscheck <Villa A> & Rate Plan" : null),
    );
    assert.equal(ok, true);
    const replyCall = calls.slice(callsBeforeReply).find((c) => c.url.endsWith("/sendMessage"));
    assert.ok(replyCall);
    assert.equal(replyCall.body.reply_to_message_id, 77);
    assert.equal(replyCall.body.text, "<pre>Crosscheck &lt;Villa A&gt; &amp; Rate Plan</pre>");
    assert.equal(
      calls.slice(callsBeforeReply).some((c) => c.url.endsWith("/editMessageText")),
      false,
    );

    // Expired handoff returns false and answers callback without sending message.
    const callsBeforeExpired = calls.length;
    const expired = await notifier.handleCallbackUpdate(
      {
        update_id: 12,
        callback_query: {
          id: "cb12",
          from: { id: "999" },
          data: "ag:999",
          message: { message_id: 78, chat: { id: "999" }, text: "KERJA" },
        },
      },
      async () => "unused",
      async () => null,
    );
    assert.equal(expired, false);
    assert.equal(
      calls.slice(callsBeforeExpired).some((c) => c.url.endsWith("/sendMessage")),
      false,
    );
    const answerCall = calls
      .slice(callsBeforeExpired)
      .find((c) => c.url.endsWith("/answerCallbackQuery"));
    assert.equal(answerCall?.body.text, "Konteks sudah kedaluwarsa.");
  });

  it("builds plain-text Antigravity handoff prompt capped at 3500 chars with up to 6 newest messages", () => {
    const messages: StoredMessage[] = Array.from({ length: 8 }, (_, i) => ({
      id: `m${i}`,
      chatId: "g@g.us",
      senderName: "Rina",
      fromMe: false,
      timestamp: 1_700_000_000_000 + i * 1000,
      text: `Pesan ke-${i + 1} ${"x".repeat(380)}`,
    }));

    const prompt = buildBedsheroHandoffPrompt({
      chatName: "Villa X System Only",
      senderName: "Rina",
      chatType: "client",
      messageTimestamp: Date.parse("2026-12-28T09:30:00+08:00"),
      timezone: "Asia/Makassar",
      summary: "Harga di OTA tidak sinkron.",
      checkFocus: "Villa X, rate plan BAR",
      suggestedAction: "Cek status sync di Bedshero.",
      imageNote: "Screenshot menunjukkan error sync.",
      recentMessages: messages,
    });

    assert.ok(prompt.length <= 3500);
    assert.ok(prompt.includes("Crosscheck Bedshero PMS (read-only dulu)"));
    assert.ok(prompt.includes("Fokus cek: Villa X, rate plan BAR"));
    assert.ok(prompt.includes("Gambar: Screenshot menunjukkan error sync."));
    assert.ok(prompt.includes("Pesan ke-8"));
    assert.equal(prompt.includes("Pesan ke-1 "), false);
    assert.equal(prompt.includes("Pesan ke-2 "), false);
    assert.ok(prompt.includes("admin.bedshero.com"));
  });
});

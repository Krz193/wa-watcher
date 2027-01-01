import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { classifyConversation } from "../src/classifier.js";
import type { StoredMessage } from "../src/types.js";

const sampleMessages: StoredMessage[] = [
  {
    id: "1",
    chatId: "g@g.us",
    senderName: "Dina",
    fromMe: false,
    timestamp: 1_700_000_000_000,
    text: "[Gambar]",
  },
];

describe("classifier", () => {
  it("parses valid JSON including suggested_action, reply_draft, and image_note", async () => {
    let capturedUrl = "";
    let capturedBody: Record<string, unknown> | null = null;

    const mockFetch: typeof fetch = async (input, init) => {
      capturedUrl = String(input);
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  is_work: true,
                  urgency: "urgent",
                  needs_reply: true,
                  summary: "Error 500 muncul saat login di production.",
                  image_note: "Screenshot DevTools menampilkan HTTP 500 pada /api/login.",
                  suggested_action: "Cek log server auth dan koneksi database.",
                  reply_draft: "Untuk ubah harga:\n1. Buka Channel Manager -> Rates & Availabilities.\n2. Klik Update by Date lalu Apply Update.",
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const result = await classifyConversation(
      {
        chatName: "Tim Backend",
        messages: sampleMessages,
        image: { buffer: Buffer.from("fake-image"), mimeType: "image/png" },
        urgentKeywordHit: false,
        knowledgeSnippet: "Aturan inti Bedshero: gunakan Update by Date.",
        chatType: "internal",
      },
      {
        baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai/",
        apiKey: "test-key",
        model: "gemini-2.5-flash",
        enableVision: true,
        fetchFn: mockFetch,
      },
    );

    assert.equal(
      capturedUrl,
      "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
    );
    const messages = (capturedBody as { messages: Array<{ role: string; content: unknown }> } | null)?.messages;
    assert.equal(messages?.[1]?.role, "user");
    assert.equal(Array.isArray(messages?.[1]?.content), true);
    const userParts = messages?.[1]?.content as Array<{ type: string; text?: string }>;
    assert.ok(userParts[0]?.text?.includes("Update by Date"));
    assert.ok(userParts[0]?.text?.includes("INTERNAL TIM"));
    assert.equal(String(messages?.[0]?.content).includes("Update by Date"), false);

    assert.equal(result.is_work, true);
    assert.equal(result.urgency, "urgent");
    assert.equal(result.needs_reply, true);
    assert.equal(result.image_note, "Screenshot DevTools menampilkan HTTP 500 pada /api/login.");
    assert.equal(result.suggested_action, "Cek log server auth dan koneksi database.");
    assert.equal(
      result.reply_draft,
      "Untuk ubah harga:\n1. Buka Channel Manager -> Rates & Availabilities.\n2. Klik Update by Date lalu Apply Update.",
    );
    assert.equal(result.needs_manual_check, undefined);
  });

  it("flags needs_manual_check when vision is enabled but model omits image_note", async () => {
    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  is_work: true,
                  urgency: "normal",
                  needs_reply: false,
                  summary: "Ada gambar tanpa deskripsi.",
                }),
              },
            },
          ],
        }),
        { status: 200 },
      );

    const result = await classifyConversation(
      {
        chatName: "Tim Backend",
        messages: sampleMessages,
        image: { buffer: Buffer.from("fake-image"), mimeType: "image/jpeg" },
        urgentKeywordHit: false,
      },
      {
        baseUrl: "https://api.deepseek.com",
        apiKey: "test-key",
        model: "deepseek-flash",
        enableVision: true,
        fetchFn: mockFetch,
      },
    );

    assert.equal(result.needs_manual_check, true);
    assert.equal(result.reply_draft, undefined);
  });

  it("falls back safely on corrupted JSON and preserves urgent urgency on keyword hit", async () => {
    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: "bukan json valid" } }],
        }),
        { status: 200 },
      );

    const result = await classifyConversation(
      {
        chatName: "Ops",
        messages: sampleMessages,
        urgentKeywordHit: true,
      },
      {
        baseUrl: "https://api.deepseek.com",
        apiKey: "test-key",
        model: "deepseek-flash",
        enableVision: false,
        fetchFn: mockFetch,
      },
    );

    assert.equal(result.is_work, true);
    assert.equal(result.urgency, "urgent");
    assert.equal(result.needs_reply, true);
    assert.equal(result.needs_manual_check, true);
  });

  it("falls back safely on timeout", async () => {
    const mockFetch: typeof fetch = async (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const err = new Error("aborted");
          err.name = "AbortError";
          reject(err);
        });
      });

    const result = await classifyConversation(
      {
        chatName: "Ops",
        messages: sampleMessages,
        urgentKeywordHit: false,
        imageNeedsManualCheck: true,
      },
      {
        baseUrl: "https://api.deepseek.com",
        apiKey: "test-key",
        model: "deepseek-flash",
        enableVision: true,
        textTimeoutMs: 20,
        visionTimeoutMs: 20,
        fetchFn: mockFetch,
      },
    );

    assert.equal(result.urgency, "normal");
    assert.equal(result.needs_manual_check, true);
    assert.match(result.summary, /timeout/i);
  });

  it("handles raw unescaped newlines inside JSON strings", async () => {
    const rawWithLiteralNewline =
      '{"is_work":true,"urgency":"normal","needs_reply":true,"summary":"Cara ubah harga","reply_draft":"Langkah:\n1. Buka menu.\n2. Klik simpan."}';

    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: rawWithLiteralNewline } }] }),
        { status: 200 },
      );

    const result = await classifyConversation(
      { chatName: "BedsHero", messages: sampleMessages, urgentKeywordHit: false },
      {
        baseUrl: "https://api.deepseek.com",
        apiKey: "test-key",
        model: "deepseek-flash",
        enableVision: false,
        fetchFn: mockFetch,
      },
    );

    assert.equal(result.needs_manual_check, undefined);
    assert.equal(result.reply_draft, "Langkah:\n1. Buka menu.\n2. Klik simpan.");
  });

  it("retries once on truncated/unterminated JSON and succeeds on retry", async () => {
    let calls = 0;
    const mockFetch: typeof fetch = async () => {
      calls += 1;
      const content =
        calls === 1
          ? '{"is_work":true,"urgency":"normal","needs_reply":true,"summary":"Terpotong di tengah'
          : JSON.stringify({
              is_work: true,
              urgency: "normal",
              needs_reply: true,
              summary: "Permintaan cek akun baru.",
              reply_draft: "Baik kak, kami cek ya.",
            });
      return new Response(
        JSON.stringify({ choices: [{ finish_reason: calls === 1 ? "length" : "stop", message: { content } }] }),
        { status: 200 },
      );
    };

    const result = await classifyConversation(
      { chatName: "Hospitality Bali System Only", messages: sampleMessages, urgentKeywordHit: false },
      {
        baseUrl: "https://api.deepseek.com",
        apiKey: "test-key",
        model: "deepseek-flash",
        enableVision: false,
        fetchFn: mockFetch,
      },
    );

    assert.equal(calls, 2);
    assert.equal(result.needs_manual_check, undefined);
    assert.equal(result.summary, "Permintaan cek akun baru.");
  });

  it("parses needs_bedshero_check and bedshero_check_focus only when actionable", async () => {
    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  is_work: true,
                  urgency: "normal",
                  needs_reply: true,
                  summary: "Harga kamar di Booking.com tidak sinkron dengan Bedshero.",
                  suggested_action: "Cek mapping rate plan dan status sync di Bedshero.",
                  reply_draft: "Baik kak, kami cek terlebih dahulu ya kak.",
                  needs_bedshero_check: true,
                  bedshero_check_focus: "Properti Villa X, Deluxe Room, rate plan BAR tanggal 1-3 Jan.",
                }),
              },
            },
          ],
        }),
        { status: 200 },
      );

    const hit = await classifyConversation(
      { chatName: "Villa X System Only", messages: sampleMessages, urgentKeywordHit: false },
      {
        baseUrl: "https://api.deepseek.com",
        apiKey: "test-key",
        model: "deepseek-flash",
        enableVision: false,
        fetchFn: mockFetch,
      },
    );

    assert.equal(hit.needs_bedshero_check, true);
    assert.equal(
      hit.bedshero_check_focus,
      "Properti Villa X, Deluxe Room, rate plan BAR tanggal 1-3 Jan.",
    );

    const ignoreFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  is_work: true,
                  urgency: "ignore",
                  needs_reply: false,
                  summary: "Terima kasih.",
                  needs_bedshero_check: true,
                  bedshero_check_focus: "Tidak boleh terbawa.",
                }),
              },
            },
          ],
        }),
        { status: 200 },
      );

    const ignored = await classifyConversation(
      { chatName: "Villa X System Only", messages: sampleMessages, urgentKeywordHit: false },
      {
        baseUrl: "https://api.deepseek.com",
        apiKey: "test-key",
        model: "deepseek-flash",
        enableVision: false,
        fetchFn: ignoreFetch,
      },
    );

    assert.equal(ignored.needs_bedshero_check, undefined);
    assert.equal(ignored.bedshero_check_focus, undefined);
  });
});

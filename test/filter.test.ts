import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  hasReviewKeyword,
  hasUrgentKeyword,
  isDigestWindowOpen,
  isIgnoredSuggestion,
  isInternalChat,
  isMentionOnlyChat,
  isSensitiveMessage,
  isWhitelisted,
  loadConfig,
  loadWhitelistState,
  matchesFollowUpPattern,
  resolveWhitelistedId,
  saveWhitelistState,
  shouldTriggerMentionOnly,
} from "../src/filter.js";

const baseConfig = {
  timezone: "Asia/Makassar",
  whitelist: ["1203630001@g.us", "628123456789@s.whatsapp.net"],
  workHours: { start: "09:00", end: "18:00", days: [1, 2, 3, 4, 5] },
  urgentKeywords: ["urgent", "server down", "error 500"],
  sensitivePatterns: [
    "\\b(otp|kode\\s*verifikasi|verification\\s*code)\\b",
    "\\b(mutasi\\s*rekening|cvv|pin\\s*atm)\\b",
  ],
};

describe("filter", () => {
  it("ignores non-whitelisted chats and unifies @lid with altChatId", () => {
    assert.equal(isWhitelisted(baseConfig, "999999@s.whatsapp.net"), false);
    assert.equal(isWhitelisted(baseConfig, "1203630001@g.us"), true);
    assert.equal(
      resolveWhitelistedId(baseConfig, "1234567890@lid", "628123456789@s.whatsapp.net"),
      "628123456789@s.whatsapp.net",
    );
  });

  it("filters OTP and sensitive banking messages", () => {
    assert.equal(isSensitiveMessage(baseConfig, "Kode verifikasi kamu adalah 123456"), true);
    assert.equal(isSensitiveMessage(baseConfig, "OTP login bank: 987654"), true);
    assert.equal(isSensitiveMessage(baseConfig, "Tolong cek mutasi rekening bulan ini"), true);
    assert.equal(isSensitiveMessage(baseConfig, "API login return error 500 di staging"), false);
  });

  it("detects urgent keywords with word boundaries", () => {
    assert.equal(hasUrgentKeyword(baseConfig, "Ini URGENT banget tolong cek"), true);
    assert.equal(hasUrgentKeyword(baseConfig, "Kayaknya server down nih"), true);
    assert.equal(hasUrgentKeyword(baseConfig, "Muncul error 500 waktu checkout"), true);
    assert.equal(hasUrgentKeyword(baseConfig, "Nanti siang kita bahas ya"), false);
  });

  it("checks WITA (Asia/Makassar, UTC+8) Mon-Fri digest hours accurately", () => {
    // 2026-12-28 is Monday
    assert.equal(isDigestWindowOpen(new Date("2026-12-28T08:59:00+08:00"), baseConfig), false);
    assert.equal(isDigestWindowOpen(new Date("2026-12-28T09:00:00+08:00"), baseConfig), true);
    assert.equal(isDigestWindowOpen(new Date("2026-12-28T18:00:00+08:00"), baseConfig), true);
    assert.equal(isDigestWindowOpen(new Date("2026-12-28T18:01:00+08:00"), baseConfig), false);

    // 2026-12-26 is Saturday, 2026-12-27 is Sunday
    assert.equal(isDigestWindowOpen(new Date("2026-12-26T10:00:00+08:00"), baseConfig), false);
    assert.equal(isDigestWindowOpen(new Date("2026-12-27T14:00:00+08:00"), baseConfig), false);

    // Friday 18:00 WITA (UTC 10:00) open, 18:01 queued
    assert.equal(isDigestWindowOpen(new Date("2026-12-25T10:00:00Z"), baseConfig), true);
    assert.equal(isDigestWindowOpen(new Date("2026-12-25T10:01:00Z"), baseConfig), false);

    // Split ranges with lunch break (09:00-12:00, 13:00-18:00 WITA)
    const splitConfig = {
      ...baseConfig,
      workHours: {
        ranges: [
          { start: "09:00", end: "12:00" },
          { start: "13:00", end: "18:00" },
        ],
        days: [1, 2, 3, 4, 5],
      },
    };
    assert.equal(isDigestWindowOpen(new Date("2026-12-28T12:00:00+08:00"), splitConfig), true);
    assert.equal(isDigestWindowOpen(new Date("2026-12-28T12:01:00+08:00"), splitConfig), false);
    assert.equal(isDigestWindowOpen(new Date("2026-12-28T12:59:00+08:00"), splitConfig), false);
    assert.equal(isDigestWindowOpen(new Date("2026-12-28T13:00:00+08:00"), splitConfig), true);
  });

  it("matches local review keywords, ignored list, and saves config lists safely", () => {
    const reviewConfig = {
      reviewKeywords: ["bedshero", "djitugo", "invoice"],
      ignoredSuggestions: ["ignored@g.us"],
    };
    assert.equal(hasReviewKeyword(reviewConfig, "Kak mau tanya soal Bedshero"), true);
    assert.equal(hasReviewKeyword(reviewConfig, "Bisa dikirim invoicenya kak?"), true);
    assert.equal(hasReviewKeyword(reviewConfig, "Besok makan bakso yuk"), false);
    assert.equal(hasReviewKeyword(reviewConfig, "Ini bukan subinvoice"), false);
    assert.equal(isIgnoredSuggestion(reviewConfig, "ignored@g.us"), true);
    assert.equal(isIgnoredSuggestion(reviewConfig, "other@g.us"), false);

    const dir = mkdtempSync(join(tmpdir(), "wa-cfg-"));
    try {
      const statePath = join(dir, "data", "whitelist.json");
      const migrated = loadWhitelistState(statePath, {
        whitelist: ["a@g.us", "a@g.us"],
        ignoredSuggestions: ["c@g.us"],
        internalChats: ["a@g.us"],
      });
      assert.equal(migrated.migrated, true);
      assert.deepEqual(migrated.state.whitelist, ["a@g.us"]);
      assert.deepEqual(migrated.state.ignoredSuggestions, ["c@g.us"]);
      assert.deepEqual(migrated.state.internalChats, ["a@g.us"]);

      saveWhitelistState(statePath, {
        whitelist: ["a@g.us", "b@s.whatsapp.net"],
        ignoredSuggestions: ["c@g.us"],
        internalChats: ["a@g.us"],
        extraFollowUpPatterns: ["tim\\s+website\\s+example"],
        mentionOnlyChats: ["d@g.us"],
        myAliases: ["budi"],
        mentionBypassKeywords: ["bnl"],
      });
      const reloaded = loadWhitelistState(statePath, { whitelist: [], ignoredSuggestions: [] });
      assert.equal(reloaded.migrated, false);
      assert.deepEqual(reloaded.state.whitelist, ["a@g.us", "b@s.whatsapp.net"]);
      assert.deepEqual(reloaded.state.ignoredSuggestions, ["c@g.us"]);
      assert.deepEqual(reloaded.state.extraFollowUpPatterns, ["tim\\s+website\\s+example"]);
      assert.deepEqual(reloaded.state.mentionOnlyChats, ["d@g.us"]);
      assert.deepEqual(reloaded.state.myAliases, ["budi"]);
      assert.deepEqual(reloaded.state.mentionBypassKeywords, ["bnl"]);
      assert.equal(isInternalChat(reloaded.state, "a@g.us"), true);
      assert.equal(isInternalChat(reloaded.state, "b@s.whatsapp.net"), false);
      assert.equal(isMentionOnlyChat(reloaded.state, "d@g.us"), true);
      assert.equal(isMentionOnlyChat(reloaded.state, "a@g.us"), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("blocks actual OTP codes in config.json while allowing 2FA/login support questions", () => {
    const config = loadConfig("./config.json");

    // Actual OTP / sensitive values must stay blocked
    assert.equal(isSensitiveMessage(config, "Kode verifikasi kamu adalah 123456"), true);
    assert.equal(isSensitiveMessage(config, "OTP login bank: 987654"), true);
    assert.equal(isSensitiveMessage(config, "482910 is your verification code"), true);
    assert.equal(isSensitiveMessage(config, "Jangan berikan kode ini ke siapa pun"), true);
    assert.equal(isSensitiveMessage(config, "Tolong cek mutasi rekening bulan ini"), true);

    // Support questions without a real OTP code must NOT be silently dropped
    assert.equal(
      isSensitiveMessage(config, "Kak kenapa pas login diminta kode verifikasi terus?"),
      false,
    );
    assert.equal(
      isSensitiveMessage(config, "Bisa bantu reset password akun properti kami?"),
      false,
    );
    assert.equal(
      isSensitiveMessage(config, "Opsi remember device untuk OTP tidak muncul"),
      false,
    );

    // Tuned client keywords
    assert.equal(hasUrgentKeyword(config, "Ada double booking di Booking.com!"), true);
    assert.equal(hasUrgentKeyword(config, "Staf tidak bisa login ke sistem"), true);
    assert.equal(hasReviewKeyword(config, "Mohon bantu stop sell di channel manager"), true);
    assert.equal(
      matchesFollowUpPattern(config, "Masa berlaku website contoh.com akan segera habis"),
      true,
    );
    assert.equal(
      matchesFollowUpPattern(config, "Apakah ingin perpanjangan domain tahun ini?"),
      true,
    );
    assert.equal(matchesFollowUpPattern(config, "Oke siap nanti kabari ya"), false);

    // Hybrid mentionOnlyChats gate
    assert.equal(
      shouldTriggerMentionOnly(
        "Tolong analisis alasan klien termination untuk tim ecommerce",
        ["budi"],
        config.mentionBypassKeywords,
      ),
      false,
    );
    assert.equal(
      shouldTriggerMentionOnly(
        "Website masih mengarah ke booking engine lama",
        ["budi"],
        config.mentionBypassKeywords,
      ),
      true,
    );
    assert.equal(
      shouldTriggerMentionOnly("[TAG_SAYA] cek laporan ini ya", ["budi"], config.mentionBypassKeywords),
      true,
    );
    assert.equal(
      shouldTriggerMentionOnly("Budi tolong bantu cek sebentar", ["budi"], config.mentionBypassKeywords),
      true,
    );
  });
});

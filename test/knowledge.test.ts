import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { loadKnowledgeBase, loadRoleContext, selectRelevantKnowledge } from "../src/knowledge.js";

function withTempKnowledgeDir(files: Record<string, string>, fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "wa-kb-"));
  try {
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(dir, name), content, "utf8");
    }
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("knowledge loader", () => {
  it("returns empty string for missing directory or unrelated casual chat", () => {
    const missing = loadKnowledgeBase(join(tmpdir(), "does-not-exist-wa-kb"));
    assert.equal(missing.fileCount, 0);
    assert.equal(selectRelevantKnowledge(missing, "Grup Santai", ["ok siap makasih"]), "");

    withTempKnowledgeDir(
      {
        "_role.md": "Peran: Web Dev Djitugo & Tech Support Bedshero.",
        "bedshero-pms-support-guide.md": "## Rates\nArahkan ke Update by Date untuk ubah harga.",
      },
      (dir) => {
        const kb = loadKnowledgeBase(dir);
        assert.equal(kb.fileCount, 1);
        assert.equal(loadRoleContext(dir), "Peran: Web Dev Djitugo & Tech Support Bedshero.");
        assert.equal(selectRelevantKnowledge(kb, "Alumni 9i", ["makan siang yuk"]), "");
      },
    );
  });

  it("picks PMS support guide and skips API docs for non-technical Bedshero questions", () => {
    withTempKnowledgeDir(
      {
        "bedshero-pms-support-guide.md": [
          "## Channel Manager",
          "Untuk ubah harga kamar harian gunakan Update by Date di Rates & Availabilities.",
          "## Housekeeping",
          "Status kamar terdiri dari Clean, Dirty, Ready.",
        ].join("\n"),
        "bedshero-pms-api-guide.md": [
          "## Rates Endpoint",
          "GET /api/v4/rates returns harga kamar rates JSON payload.",
        ].join("\n"),
      },
      (dir) => {
        const kb = loadKnowledgeBase(dir);
        const snippet = selectRelevantKnowledge(kb, "BedsHero Team", [
          "Kak kenapa harga kamar di OTA belum berubah?",
        ]);
        assert.ok(snippet.includes("Aturan inti Bedshero"));
        assert.ok(snippet.includes("bedshero-pms-support-guide.md"));
        assert.equal(snippet.includes("bedshero-pms-api-guide.md"), false);

        // System-only clients commonly say "sistem" instead of "Bedshero PMS".
        const systemOnlySnippet = selectRelevantKnowledge(
          kb,
          "SYSTEM ONLY HOTEL PRIMA ASRI 153",
          ["Kak di sistem harga belum berubah"],
        );
        assert.ok(systemOnlySnippet.includes("Aturan inti Bedshero"));
        assert.ok(systemOnlySnippet.includes("bedshero-pms-support-guide.md"));
      },
    );
  });

  it("includes API guide when message mentions technical API terms", () => {
    withTempKnowledgeDir(
      {
        "bedshero-pms-api-guide.md": [
          "## Usage Endpoint",
          "Endpoint GET /api/v4/billing/usage returns JSON error 500 on db failure.",
        ].join("\n"),
      },
      (dir) => {
        const kb = loadKnowledgeBase(dir);
        const snippet = selectRelevantKnowledge(kb, "BedsHero Team", [
          "API endpoint /billing/usage return error 500 JSON",
        ]);
        assert.ok(snippet.includes("bedshero-pms-api-guide.md"));
      },
    );
  });

  it("selects billing doc for invoice questions and caps length at maxChars", () => {
    withTempKnowledgeDir(
      {
        "bedshero-billing-support-guide.md": [
          "## Invoice dan Void",
          `Invoice terbit tidak bisa diedit, hapus pembayaran lalu Void. ${"detail ".repeat(200)}`,
        ].join("\n"),
        "poshero-guide.md": [
          "## Printer Struk",
          "Printer bluetooth POSHero pakai kertas 58mm.",
        ].join("\n"),
      },
      (dir) => {
        const kb = loadKnowledgeBase(dir);
        const billing = selectRelevantKnowledge(
          kb,
          "BEDS HERO PAYMENT GROUP",
          ["Gimana cara void invoice yang sudah terbit?"],
          600,
        );
        assert.ok(billing.includes("bedshero-billing-support-guide.md"));
        assert.ok(billing.length <= 600);

        // Future system doc works automatically without code changes.
        const pos = selectRelevantKnowledge(kb, "POSHero Support", [
          "Printer bluetooth struk tidak konek",
        ]);
        assert.ok(pos.includes("poshero-guide.md"));
        assert.equal(pos.includes("Aturan inti Bedshero"), false);
      },
    );
  });
});

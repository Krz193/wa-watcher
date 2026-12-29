import "dotenv/config";
import { classifyConversation } from "./classifier.js";
import { loadConfig, hasUrgentKeyword } from "./filter.js";
import { loadKnowledgeBase, loadRoleContext, selectRelevantKnowledge } from "./knowledge.js";

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

interface SmokeCase {
  label: string;
  chatName: string;
  text: string;
}

async function main(): Promise<void> {
  const configPath = process.env.CONFIG_PATH?.trim() || "./config.json";
  const knowledgeDir = process.env.KNOWLEDGE_DIR?.trim() || "./knowledge";
  const config = loadConfig(configPath);
  const kb = loadKnowledgeBase(knowledgeDir);
  const roleContext = loadRoleContext(knowledgeDir);
  const effectiveWorkContext =
    [config.workContext, roleContext].filter(Boolean).join("\n\n") || undefined;

  const aiBaseUrl = requireEnv("AI_BASE_URL");
  const aiApiKey = requireEnv("AI_API_KEY");
  const aiModel = requireEnv("AI_MODEL");
  const enableVision = (process.env.ENABLE_VISION ?? "true").toLowerCase() === "true";

  const customArg = process.argv.slice(2).join(" ").trim();
  const cases: SmokeCase[] = customArg
    ? [{ label: "Custom", chatName: "Hospitality Bali System Only", text: customArg }]
    : [
        {
          label: "Multi-step Bedshero ('sistem')",
          chatName: "Hospitality Bali System Only",
          text: "Kak gimana cara ubah harga kamar harian di sistem?",
        },
        {
          label: "Follow-up non-step",
          chatName: "Hospitality Bali System Only",
          text: "Tolong buatkan personal login untuk email contoh@hotel.com ya kak.",
        },
      ];

  console.log(
    `[SMOKE] model=${aiModel} | baseUrl=${aiBaseUrl} | docs=${kb.fileCount} files (${kb.sections.length} sections)`,
  );

  let failed = 0;

  for (const testCase of cases) {
    const knowledgeSnippet = selectRelevantKnowledge(kb, testCase.chatName, [testCase.text]);
    const urgentKeywordHit = hasUrgentKeyword(config, testCase.text);

    const start = Date.now();
    const result = await classifyConversation(
      {
        chatName: testCase.chatName,
        messages: [
          {
            id: "smoke-1",
            chatId: "smoke@g.us",
            senderName: "Klien Test",
            fromMe: false,
            timestamp: Date.now(),
            text: testCase.text,
          },
        ],
        urgentKeywordHit,
        knowledgeSnippet: knowledgeSnippet || undefined,
      },
      {
        baseUrl: aiBaseUrl,
        apiKey: aiApiKey,
        model: aiModel,
        enableVision,
        workContext: effectiveWorkContext,
      },
    );
    const elapsedMs = Date.now() - start;

    console.log(`\n=== ${testCase.label} (${elapsedMs} ms, docs=${knowledgeSnippet.length} chars) ===`);
    console.log(JSON.stringify(result, null, 2));

    if (result.needs_manual_check) {
      failed += 1;
    }
  }

  if (failed > 0) {
    console.error(`\n[SMOKE] GAGAL: ${failed}/${cases.length} case masuk fallback.`);
    process.exit(1);
  }
  console.log(`\n[SMOKE] OK: ${cases.length}/${cases.length} case valid JSON tanpa error.`);
}

main().catch((err) => {
  console.error("[SMOKE FATAL]", err instanceof Error ? err.message : err);
  process.exit(1);
});

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

export interface KnowledgeSection {
  source: string;
  sourceStem: string;
  heading: string;
  content: string;
  isApiDoc: boolean;
  searchHeading: string;
  searchBody: string;
}

export interface KnowledgeBase {
  fileCount: number;
  sections: KnowledgeSection[];
}

const DEFAULT_MAX_CHARS = 3_200;
const MIN_SCORE = 3;

const STOPWORDS = new Set([
  "yang", "dan", "atau", "untuk", "dengan", "dari", "pada", "ini", "itu", "ada",
  "tidak", "bisa", "akan", "sudah", "belum", "juga", "kalau", "jika", "karena",
  "saya", "aku", "kamu", "kita", "mereka", "nya", "yaa", "yah", "deh", "nih",
  "tolong", "mohon", "halo", "hai", "selamat", "pagi", "siang", "sore", "malam",
  "cek", "test", "tes", "apa", "gimana", "bagaimana", "kenapa", "kapan", "mana",
  "the", "and", "for", "with", "from", "this", "that", "not", "can", "are", "was",
  "gambar", "video", "audio", "stiker", "dokumen",
]);

const API_DOC_PATTERN = /(api-guide|api_guide|BEDSHERO_PMS\.md)/i;
const TECH_QUERY_PATTERN =
  /\b(api|endpoint|webhook|json|http|500|401|403|404|curl|bearer|payload|response|schema|query\s*param|keyset|token\s*expired|stack\s*trace)\b/i;

const BEDSHERO_TRIGGER_PATTERN =
  /\b(bedshero|beds\s*hero|pms|system\s*only|sistem(nya)?|channex|dynamic\s*pricing|dpm|rate\s*plan|stop\s*sell|avl|fo\s*cashier|housekeeping|month\s*close|billing\.bedshero|admin\.bedshero)\b/i;

const BEDSHERO_GUARDRAILS = [
  "Aturan inti Bedshero (rujukan internal):",
  "- Untuk bantuan klien/user, utamakan langkah UI non-teknis (nama menu/tab/tombol), bukan endpoint API.",
  "- Untuk ubah harga harian: arahkan ke Channel Manager -> Rates & Availabilities -> Update by Date (Room & Rate Settings hanya untuk setup awal).",
  "- Jangan sarankan aksi berisiko (Sync Now, Full Sync, Void, Deactivate, Remove, Rotate key, Create draft/Issue) tanpa persetujuan/pengecekan dulu.",
].join("\n");

function tokenize(text: string): string[] {
  const matches = text.toLowerCase().match(/[a-z0-9]{2,}/g) ?? [];
  const unique = new Set<string>();
  for (const token of matches) {
    if (STOPWORDS.has(token)) continue;
    if (token.length < 3 && !/^(va|ui|id|ppn|ota|dpm|avl|cta|ctd|api|pms|pos|500|401|403|404)$/.test(token)) {
      continue;
    }
    unique.add(token);
  }
  return Array.from(unique);
}

function splitMarkdownSections(filename: string, raw: string): KnowledgeSection[] {
  const lines = raw.split(/\r?\n/);
  const sourceStem = filename.replace(/\.md$/i, "").replace(/[-_]+/g, " ").toLowerCase();
  const isApiDoc = API_DOC_PATTERN.test(filename);
  const sections: KnowledgeSection[] = [];

  let h2 = "";
  let heading = filename;
  let buffer: string[] = [];

  const flush = (): void => {
    const content = buffer.join("\n").trim();
    if (!content) return;
    const fullHeading = heading.trim();
    sections.push({
      source: filename,
      sourceStem,
      heading: fullHeading,
      content,
      isApiDoc,
      searchHeading: `${sourceStem} ${fullHeading}`.toLowerCase(),
      searchBody: content.toLowerCase(),
    });
  };

  for (const line of lines) {
    const h2Match = /^##\s+(.+)$/.exec(line);
    const h3Match = /^###\s+(.+)$/.exec(line);

    if (h2Match) {
      flush();
      h2 = h2Match[1]?.trim() ?? "";
      heading = h2 || filename;
      buffer = [];
      continue;
    }
    if (h3Match) {
      flush();
      const h3 = h3Match[1]?.trim() ?? "";
      heading = h2 ? `${h2} > ${h3}` : h3 || filename;
      buffer = [];
      continue;
    }
    buffer.push(line);
  }
  flush();

  return sections;
}

/**
 * Loads all top-level `.md` documentation files from `dir` into lightweight in-memory sections.
 * Files starting with `_` (such as `_role.md`) are skipped here so they are not keyword-indexed.
 * Missing or empty directory safely returns an empty KnowledgeBase.
 */
export function loadKnowledgeBase(dir: string): KnowledgeBase {
  if (!dir || !existsSync(dir)) {
    return { fileCount: 0, sections: [] };
  }

  const files = readdirSync(dir)
    .filter((name) => name.toLowerCase().endsWith(".md") && !name.startsWith("_"))
    .sort();

  const sections: KnowledgeSection[] = [];
  for (const file of files) {
    try {
      const content = readFileSync(join(dir, file), "utf8");
      sections.push(...splitMarkdownSections(basename(file), content));
    } catch {
      // Skip unreadable file without crashing startup.
    }
  }

  return { fileCount: files.length, sections };
}

/**
 * Loads optional `_role.md` containing the owner's role and reply guidelines.
 * Always included in the AI system prompt when present (benefits from prompt caching).
 */
export function loadRoleContext(dir: string): string {
  if (!dir) return "";
  const rolePath = join(dir, "_role.md");
  if (!existsSync(rolePath)) return "";
  try {
    return readFileSync(rolePath, "utf8").trim();
  } catch {
    return "";
  }
}

function trimAtLineBoundary(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const suffix = "\n...(dipotong)";
  const limit = Math.max(0, maxChars - suffix.length);
  const sliced = text.slice(0, limit);
  const lastNewline = sliced.lastIndexOf("\n");
  const clean = lastNewline > limit * 0.5 ? sliced.slice(0, lastNewline) : sliced;
  return `${clean.trimEnd()}${suffix}`;
}

/**
 * Selects only the highest-relevance markdown sections for the current chat & messages.
 * Returns "" when no doc matches so casual/unrelated chats spend 0 extra tokens.
 */
export function selectRelevantKnowledge(
  kb: KnowledgeBase,
  chatName: string,
  messageTexts: string[],
  maxChars: number = DEFAULT_MAX_CHARS,
): string {
  if (kb.sections.length === 0 || maxChars <= 0) return "";

  const combinedText = `${chatName}\n${messageTexts.join("\n")}`;
  const queryTokens = tokenize(combinedText);
  if (queryTokens.length === 0) return "";

  const wantsApiDocs = TECH_QUERY_PATTERN.test(combinedText);
  const isBedsheroContext = BEDSHERO_TRIGGER_PATTERN.test(combinedText);

  const scored: Array<{ section: KnowledgeSection; score: number }> = [];
  for (const section of kb.sections) {
    if (section.isApiDoc && !wantsApiDocs) continue;

    let score = 0;
    for (const token of queryTokens) {
      if (section.searchHeading.includes(token)) {
        score += 4;
      } else if (section.searchBody.includes(token)) {
        score += 1;
      }
    }

    // Small domain tie-breaker for billing vs support vs UI docs.
    if (isBedsheroContext && section.sourceStem.includes("bedshero")) {
      if (/\b(billing|invoice|tagihan|ppn|trial|month\s*close|void|doku|x-key|rotate\s*key)\b/i.test(combinedText)) {
        if (section.sourceStem.includes("billing")) score += 4;
      } else if (/\b(cara|tutorial|langkah|setup|atur|tombol|menu)\b/i.test(combinedText)) {
        if (section.sourceStem.includes("ui")) score += 3;
      } else if (section.sourceStem.includes("support")) {
        score += 2;
      }
    }

    if (score >= MIN_SCORE) {
      scored.push({ section, score });
    }
  }

  if (scored.length === 0 && !isBedsheroContext) {
    return "";
  }

  scored.sort((a, b) => b.score - a.score);

  const parts: string[] = [];
  let remaining = maxChars;

  if (isBedsheroContext && (scored.length === 0 || remaining >= BEDSHERO_GUARDRAILS.length + 300)) {
    parts.push(BEDSHERO_GUARDRAILS);
    remaining -= BEDSHERO_GUARDRAILS.length + 2;
  }

  for (const { section } of scored) {
    if (remaining < 180) break;
    const header = `[${section.source} — ${section.heading}]`;
    const budget = remaining - header.length - 1;
    if (budget < 120) continue;

    const body = trimAtLineBoundary(section.content, Math.min(budget, 1_400));
    const block = `${header}\n${body}`;
    parts.push(block);
    remaining -= block.length + 2;
  }

  return parts.join("\n\n").trim();
}

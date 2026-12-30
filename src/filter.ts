import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { AppConfig, TimeRange } from "./types.js";

const WEEKDAY_TO_ISO: Record<string, number> = {
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
  Sun: 7,
};

function parseHhMm(value: string): number {
  const match = /^(\d{2}):(\d{2})$/.exec(value.trim());
  if (!match) {
    throw new Error(`Invalid time format "${value}", expected HH:MM`);
  }
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) {
    throw new Error(`Out-of-range time "${value}"`);
  }
  return hours * 60 + minutes;
}

function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function resolveRanges(workHours: AppConfig["workHours"]): TimeRange[] {
  if (Array.isArray(workHours.ranges) && workHours.ranges.length > 0) {
    return workHours.ranges;
  }
  if (workHours.start && workHours.end) {
    return [{ start: workHours.start, end: workHours.end }];
  }
  throw new Error("workHours must define either ranges[] or start/end");
}

export function loadConfig(configPath: string): AppConfig {
  const raw = readFileSync(configPath, "utf8");
  const parsed = JSON.parse(raw) as Partial<AppConfig>;

  if (!parsed.timezone || !Array.isArray(parsed.whitelist) || !parsed.workHours) {
    throw new Error(`Invalid config at ${configPath}: timezone, whitelist, and workHours are required`);
  }

  // Validate all configured time ranges early at startup.
  const ranges = resolveRanges(parsed.workHours);
  for (const range of ranges) {
    parseHhMm(range.start);
    parseHhMm(range.end);
  }

  return {
    timezone: parsed.timezone,
    whitelistFile:
      typeof parsed.whitelistFile === "string" && parsed.whitelistFile.trim()
        ? parsed.whitelistFile.trim()
        : "./data/whitelist.json",
    whitelist: parsed.whitelist.map((id) => id.trim()).filter(Boolean),
    workHours: {
      ranges,
      days: Array.isArray(parsed.workHours.days) && parsed.workHours.days.length > 0
        ? parsed.workHours.days
        : [1, 2, 3, 4, 5],
    },
    urgentRespectsWorkHours: Boolean(parsed.urgentRespectsWorkHours),
    normalRealtimeInWorkHours: parsed.normalRealtimeInWorkHours ?? true,
    debounceSeconds: parsed.debounceSeconds ?? 45,
    digestIntervalMinutes: parsed.digestIntervalMinutes ?? 10,
    contextLimit: parsed.contextLimit ?? 10,
    bufferMaxPerChat: parsed.bufferMaxPerChat ?? 50,
    retentionDays: parsed.retentionDays ?? 7,
    maxImageBytes: parsed.maxImageBytes ?? 3 * 1024 * 1024,
    urgentKeywords: Array.isArray(parsed.urgentKeywords) ? parsed.urgentKeywords : [],
    reviewKeywords: Array.isArray(parsed.reviewKeywords) ? parsed.reviewKeywords : [],
    ignoredSuggestions: Array.isArray(parsed.ignoredSuggestions)
      ? parsed.ignoredSuggestions.map((id) => id.trim()).filter(Boolean)
      : [],
    internalChats: Array.isArray(parsed.internalChats)
      ? parsed.internalChats.map((id) => id.trim()).filter(Boolean)
      : [],
    followUpPatterns: Array.isArray(parsed.followUpPatterns) ? parsed.followUpPatterns : [],
    mentionBypassKeywords: Array.isArray(parsed.mentionBypassKeywords)
      ? parsed.mentionBypassKeywords.map((k) => k.trim()).filter(Boolean)
      : [],
    followUpDays:
      typeof parsed.followUpDays === "number" && parsed.followUpDays > 0
        ? parsed.followUpDays
        : 14,
    sensitivePatterns: Array.isArray(parsed.sensitivePatterns) ? parsed.sensitivePatterns : [],
    workContext: typeof parsed.workContext === "string" ? parsed.workContext.trim() : undefined,
  };
}

/**
 * Matches chatId or altChatId against whitelist and returns the matched canonical ID.
 * Keeps `@lid` and `@s.whatsapp.net` chats unified when either ID is whitelisted.
 */
export function resolveWhitelistedId(
  config: Pick<AppConfig, "whitelist">,
  chatId: string,
  altChatId?: string,
): string | null {
  const allowSet = new Set(config.whitelist);
  if (allowSet.has(chatId)) return chatId;
  if (altChatId && allowSet.has(altChatId)) return altChatId;
  return null;
}

export function isWhitelisted(
  config: Pick<AppConfig, "whitelist">,
  chatId: string,
  altChatId?: string,
): boolean {
  return resolveWhitelistedId(config, chatId, altChatId) !== null;
}

export function compileSensitivePatterns(patterns: string[]): RegExp[] {
  return patterns.map((pattern) => new RegExp(pattern, "i"));
}

export function isSensitiveMessage(
  config: Pick<AppConfig, "sensitivePatterns">,
  text: string,
): boolean {
  if (!text) return false;
  for (const pattern of config.sensitivePatterns) {
    try {
      if (new RegExp(pattern, "i").test(text)) {
        return true;
      }
    } catch {
      // Skip malformed regex entry rather than crashing the watcher.
    }
  }
  return false;
}

export function hasUrgentKeyword(
  config: Pick<AppConfig, "urgentKeywords">,
  text: string,
): boolean {
  if (!text) return false;
  for (const rawKeyword of config.urgentKeywords) {
    const keyword = rawKeyword.trim();
    if (!keyword) continue;
    const regex = new RegExp(`\\b${escapeRegExp(keyword)}\\b`, "i");
    if (regex.test(text)) {
      return true;
    }
  }
  return false;
}

export function hasReviewKeyword(
  config: Pick<AppConfig, "reviewKeywords">,
  text: string,
): boolean {
  if (!text) return false;
  for (const rawKeyword of config.reviewKeywords) {
    const keyword = rawKeyword.trim();
    if (!keyword) continue;
    // Allow common Indonesian suffixes (-nya, -ku, -mu, -an) while keeping leading word boundary.
    const regex = new RegExp(`\\b${escapeRegExp(keyword)}(?:nya|ku|mu|an)?\\b`, "i");
    if (regex.test(text)) {
      return true;
    }
  }
  return false;
}

export function matchesFollowUpPattern(
  config: Pick<AppConfig, "followUpPatterns">,
  text: string,
): boolean {
  if (!text) return false;
  for (const pattern of config.followUpPatterns) {
    try {
      if (new RegExp(pattern, "i").test(text)) {
        return true;
      }
    } catch {
      // Skip malformed regex entry rather than crashing the watcher.
    }
  }
  return false;
}

export function isIgnoredSuggestion(
  config: Pick<AppConfig, "ignoredSuggestions">,
  chatId: string,
  altChatId?: string,
): boolean {
  const ignored = new Set(config.ignoredSuggestions);
  return ignored.has(chatId) || Boolean(altChatId && ignored.has(altChatId));
}

export function isInternalChat(
  config: Pick<AppConfig, "internalChats">,
  chatId: string,
  altChatId?: string,
): boolean {
  const internal = new Set(config.internalChats);
  return internal.has(chatId) || Boolean(altChatId && internal.has(altChatId));
}

export interface WhitelistState {
  whitelist: string[];
  ignoredSuggestions: string[];
  internalChats: string[];
  /** Optional private regex patterns for outgoing follow-ups (kept outside Git). */
  extraFollowUpPatterns?: string[];
  /** Chat IDs that only trigger AI/Telegram when tagged, replied to, named, or matching bypass keywords. */
  mentionOnlyChats?: string[];
  /** Owner call names / aliases for mentionOnlyChats (kept outside Git). */
  myAliases?: string[];
  /** Additional narrow bypass keywords for mentionOnlyChats (kept outside Git). */
  mentionBypassKeywords?: string[];
}

export function isMentionOnlyChat(
  state: Pick<WhitelistState, "mentionOnlyChats">,
  chatId: string,
  altChatId?: string,
): boolean {
  const list = state.mentionOnlyChats ?? [];
  if (list.length === 0) return false;
  const set = new Set(list);
  return set.has(chatId) || Boolean(altChatId && set.has(altChatId));
}

export function shouldTriggerMentionOnly(
  text: string,
  aliases: string[],
  bypassKeywords: string[],
): boolean {
  if (!text) return false;
  if (text.includes("[TAG_SAYA]") || text.includes("[REPLY_SAYA]")) {
    return true;
  }
  for (const raw of aliases) {
    const alias = raw.trim();
    if (!alias) continue;
    if (new RegExp(`\\b${escapeRegExp(alias)}\\b`, "i").test(text)) {
      return true;
    }
  }
  for (const raw of bypassKeywords) {
    const kw = raw.trim();
    if (!kw) continue;
    if (new RegExp(`\\b${escapeRegExp(kw)}(?:nya)?\\b`, "i").test(text)) {
      return true;
    }
  }
  return false;
}

function normalizeIdList(items: unknown): string[] {
  if (!Array.isArray(items)) return [];
  return Array.from(
    new Set(
      items
        .filter((v): v is string => typeof v === "string")
        .map((id) => id.trim())
        .filter(Boolean),
    ),
  );
}

/**
 * Loads runtime whitelist state from `filePath`.
 * If missing, initializes it atomically from `fallback` (one-time migration from legacy config.json).
 */
export function loadWhitelistState(
  filePath: string,
  fallback: Partial<WhitelistState>,
): { state: WhitelistState; migrated: boolean } {
  if (existsSync(filePath)) {
    const raw = readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<WhitelistState>;
    const extraFollowUpPatterns = normalizeIdList(parsed.extraFollowUpPatterns);
    const mentionOnlyChats = normalizeIdList(parsed.mentionOnlyChats);
    const myAliases = normalizeIdList(parsed.myAliases);
    const mentionBypassKeywords = normalizeIdList(parsed.mentionBypassKeywords);
    return {
      state: {
        whitelist: normalizeIdList(parsed.whitelist),
        ignoredSuggestions: normalizeIdList(parsed.ignoredSuggestions),
        internalChats: normalizeIdList(parsed.internalChats),
        ...(extraFollowUpPatterns.length > 0 ? { extraFollowUpPatterns } : {}),
        ...(mentionOnlyChats.length > 0 ? { mentionOnlyChats } : {}),
        ...(myAliases.length > 0 ? { myAliases } : {}),
        ...(mentionBypassKeywords.length > 0 ? { mentionBypassKeywords } : {}),
      },
      migrated: false,
    };
  }

  const extraFollowUpPatterns = normalizeIdList(fallback.extraFollowUpPatterns);
  const mentionOnlyChats = normalizeIdList(fallback.mentionOnlyChats);
  const myAliases = normalizeIdList(fallback.myAliases);
  const mentionBypassKeywords = normalizeIdList(fallback.mentionBypassKeywords);
  const state: WhitelistState = {
    whitelist: normalizeIdList(fallback.whitelist),
    ignoredSuggestions: normalizeIdList(fallback.ignoredSuggestions),
    internalChats: normalizeIdList(fallback.internalChats),
    ...(extraFollowUpPatterns.length > 0 ? { extraFollowUpPatterns } : {}),
    ...(mentionOnlyChats.length > 0 ? { mentionOnlyChats } : {}),
    ...(myAliases.length > 0 ? { myAliases } : {}),
    ...(mentionBypassKeywords.length > 0 ? { mentionBypassKeywords } : {}),
  };
  saveWhitelistState(filePath, state);
  return { state, migrated: true };
}

/**
 * Atomically persists runtime whitelist state with strict 0600 permissions.
 * Leaves tracked `config.json` completely untouched and preserves optional private lists.
 */
export function saveWhitelistState(filePath: string, state: WhitelistState): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const extraFollowUpPatterns = normalizeIdList(state.extraFollowUpPatterns);
  const mentionOnlyChats = normalizeIdList(state.mentionOnlyChats);
  const myAliases = normalizeIdList(state.myAliases);
  const mentionBypassKeywords = normalizeIdList(state.mentionBypassKeywords);
  const clean: WhitelistState = {
    whitelist: normalizeIdList(state.whitelist),
    ignoredSuggestions: normalizeIdList(state.ignoredSuggestions),
    internalChats: normalizeIdList(state.internalChats),
    ...(extraFollowUpPatterns.length > 0 ? { extraFollowUpPatterns } : {}),
    ...(mentionOnlyChats.length > 0 ? { mentionOnlyChats } : {}),
    ...(myAliases.length > 0 ? { myAliases } : {}),
    ...(mentionBypassKeywords.length > 0 ? { mentionBypassKeywords } : {}),
  };
  const tmpPath = `${filePath}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(clean, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(tmpPath, filePath);
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // Ignore chmod issues on platforms that do not enforce POSIX file modes.
  }
}

/**
 * Returns true when `date` falls within configured work days and hours (inclusive of start/end minute).
 * Example for Asia/Makassar 09:00-18:00 Mon-Fri:
 * - Mon 08:59 -> false (queued)
 * - Mon 09:00 -> true  (send)
 * - Fri 18:00 -> true  (send)
 * - Fri 18:01 -> false (queued)
 * - Sat 10:00 -> false (queued)
 */
export function isDigestWindowOpen(
  date: Date,
  config: Pick<AppConfig, "timezone" | "workHours">,
): boolean {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: config.timezone,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });

  const parts = formatter.formatToParts(date);
  const weekdayStr = parts.find((p) => p.type === "weekday")?.value ?? "";
  const hourStr = parts.find((p) => p.type === "hour")?.value ?? "0";
  const minuteStr = parts.find((p) => p.type === "minute")?.value ?? "0";

  const isoDay = WEEKDAY_TO_ISO[weekdayStr];
  if (!isoDay || !config.workHours.days.includes(isoDay)) {
    return false;
  }

  const currentMinutes = Number(hourStr) * 60 + Number(minuteStr);
  const ranges = resolveRanges(config.workHours);

  return ranges.some((range) => {
    const startMinutes = parseHhMm(range.start);
    const endMinutes = parseHhMm(range.end);
    if (startMinutes <= endMinutes) {
      return currentMinutes >= startMinutes && currentMinutes <= endMinutes;
    }
    return currentMinutes >= startMinutes || currentMinutes <= endMinutes;
  });
}

export function formatLocalTime(timestampMs: number, timezone: string): string {
  return new Intl.DateTimeFormat("id-ID", {
    timeZone: timezone,
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(timestampMs));
}

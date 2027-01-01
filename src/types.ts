export interface IncomingImage {
  /** RAM-only buffer. Must never be written to SQLite or disk. */
  buffer: Buffer;
  mimeType: string;
}

export interface IncomingMessage {
  id: string;
  chatId: string;
  /** Optional alternate identifier (e.g., phone JID vs Baileys v7 LID). */
  altChatId?: string;
  chatName: string;
  senderId: string;
  senderName: string;
  fromMe: boolean;
  /** Unix epoch milliseconds. */
  timestamp: number;
  text: string;
  mediaType?: "image" | "video" | "audio" | "sticker" | "document" | "other";
  mediaFilename?: string;
  /** Present only when image passed whitelist, MIME, size <= maxImageBytes, and vision is enabled. */
  image?: IncomingImage;
  /** True when an image arrived but could not be downloaded/analyzed via vision. */
  imageNeedsManualCheck?: boolean;
}

export interface StoredMessage {
  id: string;
  chatId: string;
  senderName: string;
  fromMe: boolean;
  timestamp: number;
  text: string;
}

export type Urgency = "urgent" | "normal" | "ignore";
export type ChatType = "client" | "internal" | "followup";

export interface ClassificationResult {
  is_work: boolean;
  urgency: Urgency;
  needs_reply: boolean;
  summary: string;
  image_note?: string;
  suggested_action?: string;
  reply_draft?: string;
  needs_manual_check?: boolean;
  needs_bedshero_check?: boolean;
  bedshero_check_focus?: string;
}

export type HandoffStatus = "saved" | "pending" | "picked" | "done";

export interface AntigravityHandoff {
  id: number;
  chatId: string;
  chatName: string;
  senderName: string;
  summary: string;
  suggestedAction?: string;
  checkFocus?: string;
  promptText: string;
  status: HandoffStatus;
  createdAt: number;
  pickedAt?: number;
}

export interface DigestItem {
  id: number;
  chatId: string;
  chatName: string;
  senderName: string;
  urgency: Exclude<Urgency, "ignore">;
  chatType?: ChatType;
  needsReply: boolean;
  summary: string;
  imageNote?: string;
  suggestedAction?: string;
  replyDraft?: string;
  needsManualCheck: boolean;
  handoffId?: number;
  messageTimestamp: number;
  createdAt: number;
}

export interface TimeRange {
  /** 24-hour HH:MM format in configured timezone (e.g. "09:00"). */
  start: string;
  /** 24-hour HH:MM format in configured timezone (e.g. "12:00"). */
  end: string;
}

export interface WorkHoursConfig {
  /** Legacy single range (optional when `ranges` is provided). */
  start?: string;
  end?: string;
  /** Multiple daily active ranges, e.g. morning and afternoon sessions. */
  ranges?: TimeRange[];
  /** ISO weekdays: 1 = Monday ... 7 = Sunday. */
  days: number[];
}

export interface AppConfig {
  timezone: string;
  /** Path to runtime state file storing whitelist & ignoredSuggestions (outside Git). */
  whitelistFile: string;
  whitelist: string[];
  workHours: WorkHoursConfig;
  urgentRespectsWorkHours: boolean;
  /** When true, `normal` work alerts are sent right after debounce during active work hours. */
  normalRealtimeInWorkHours: boolean;
  debounceSeconds: number;
  digestIntervalMinutes: number;
  contextLimit: number;
  bufferMaxPerChat: number;
  retentionDays: number;
  maxImageBytes: number;
  urgentKeywords: string[];
  /** Local-only keywords to suggest non-whitelisted chats for review (never sent to AI). */
  reviewKeywords: string[];
  /** Chat IDs dismissed via the Telegram "Abaikan" button. */
  ignoredSuggestions: string[];
  /** Chat IDs belonging to internal team discussions (not clients). */
  internalChats: string[];
  /** Local-only regex patterns for outgoing (fromMe) follow-ups to auto-track temporarily. */
  followUpPatterns: string[];
  /** Narrow web/technical keywords allowed to bypass `mentionOnlyChats` gating. */
  mentionBypassKeywords: string[];
  /** Days to keep an auto-tracked follow-up active before auto-expiring. */
  followUpDays: number;
  sensitivePatterns: string[];
  workContext?: string;
}

/**
 * Swappable WhatsApp source contract.
 * No Baileys types or socket instances escape `src/wa-source.ts`.
 */
export interface MessageSource {
  start(): Promise<void>;
  stop(): Promise<void>;
}

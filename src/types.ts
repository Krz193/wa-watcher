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

export interface ClassificationResult {
  is_work: boolean;
  urgency: Urgency;
  needs_reply: boolean;
  summary: string;
  image_note?: string;
  suggested_action?: string;
  reply_draft?: string;
  needs_manual_check?: boolean;
}

export interface DigestItem {
  id: number;
  chatId: string;
  chatName: string;
  senderName: string;
  urgency: Exclude<Urgency, "ignore">;
  needsReply: boolean;
  summary: string;
  imageNote?: string;
  suggestedAction?: string;
  replyDraft?: string;
  needsManualCheck: boolean;
  messageTimestamp: number;
  createdAt: number;
}

export interface WorkHoursConfig {
  /** 24-hour HH:MM format in configured timezone (e.g. "09:00"). */
  start: string;
  /** 24-hour HH:MM format in configured timezone (e.g. "18:00"). */
  end: string;
  /** ISO weekdays: 1 = Monday ... 7 = Sunday. */
  days: number[];
}

export interface AppConfig {
  timezone: string;
  whitelist: string[];
  workHours: WorkHoursConfig;
  urgentRespectsWorkHours: boolean;
  debounceSeconds: number;
  digestIntervalMinutes: number;
  contextLimit: number;
  bufferMaxPerChat: number;
  retentionDays: number;
  maxImageBytes: number;
  urgentKeywords: string[];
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

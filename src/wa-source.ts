import { mkdirSync } from "node:fs";
import makeWASocket, {
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
  type WAMessage,
  type proto,
} from "@whiskeysockets/baileys";
import qrcode from "qrcode-terminal";
import type { IncomingImage, IncomingMessage, MessageSource } from "./types.js";

const BLOCKED_METHODS = [
  "sendMessage",
  "readMessages",
  "sendPresenceUpdate",
  "relayMessage",
] as const;

const ALLOWED_IMAGE_MIMES = new Set(["image/jpeg", "image/png", "image/webp"]);
const GROUP_CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_RECONNECT_DELAY_MS = 60_000;

export interface WaSourceOptions {
  authDir: string;
  enableVision: boolean;
  maxImageBytes: number;
  logChatIds: boolean;
  listGroups?: boolean;
  showQr: boolean;
  shouldProcessChat: (chatId: string, altChatId?: string) => boolean;
  onMessage: (msg: IncomingMessage) => Promise<void> | void;
  /** Called strictly with text/metadata only (no media download) for non-whitelisted incoming chats. */
  onNonWhitelistedMessage?: (msg: Omit<IncomingMessage, "image">) => Promise<void> | void;
  onDisconnectAlert?: (message: string) => Promise<void> | void;
}

/**
 * Explicitly blocks outbound write actions on a Baileys socket instance.
 * Exported strictly for unit testing without exposing any live socket instance.
 */
export function applyReadOnlyGuards<T extends object>(socket: T): T {
  const blockedHandler = async (): Promise<never> => {
    throw new Error("READ_ONLY_MODE: outbound action blocked");
  };

  for (const method of BLOCKED_METHODS) {
    Object.defineProperty(socket, method, {
      value: blockedHandler,
      writable: false,
      configurable: false,
      enumerable: true,
    });
  }
  return socket;
}

/**
 * Minimal silent logger compatible with Baileys' ILogger expectation (no extra pino dependency).
 */
function createSilentLogger(): Record<string, unknown> {
  const noop = (): void => {};
  const logger: Record<string, unknown> = {
    level: "silent",
    trace: noop,
    debug: noop,
    info: noop,
    warn: noop,
    error: noop,
    fatal: noop,
  };
  logger.child = () => logger;
  return logger;
}

function unwrapMessageContent(raw: proto.IMessage | null | undefined): proto.IMessage | undefined {
  let current = raw ?? undefined;
  // Guard against deeply nested wrapper chains.
  for (let i = 0; i < 6 && current; i++) {
    const next =
      current.ephemeralMessage?.message ??
      current.viewOnceMessage?.message ??
      current.viewOnceMessageV2?.message ??
      current.viewOnceMessageV2Extension?.message ??
      current.documentWithCaptionMessage?.message ??
      current.editedMessage?.message?.protocolMessage?.editedMessage;
    if (!next) break;
    current = next;
  }
  return current;
}

function getFileLengthBytes(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string" && /^\d+$/.test(value)) return Number(value);
  if (value && typeof value === "object" && "toNumber" in value) {
    const toNumber = (value as { toNumber?: unknown }).toNumber;
    if (typeof toNumber === "function") {
      const n = toNumber.call(value);
      if (typeof n === "number" && Number.isFinite(n)) return n;
    }
  }
  return null;
}

function toTimestampMs(raw: unknown): number {
  const num = getFileLengthBytes(raw);
  if (num === null || num <= 0) return Date.now();
  return num > 1_000_000_000_000 ? num : num * 1000;
}

function normalizeJid(jid: string | null | undefined): string {
  if (!jid) return "";
  const atIdx = jid.indexOf("@");
  if (atIdx === -1) return jid.trim();
  const userPart = jid.slice(0, atIdx).split(":")[0] ?? "";
  const serverPart = jid.slice(atIdx);
  return `${userPart}${serverPart}`.trim().toLowerCase();
}

function getContextInfo(content: proto.IMessage): proto.IContextInfo | null | undefined {
  return (
    content.extendedTextMessage?.contextInfo ??
    content.imageMessage?.contextInfo ??
    content.videoMessage?.contextInfo ??
    content.documentMessage?.contextInfo ??
    content.audioMessage?.contextInfo ??
    content.stickerMessage?.contextInfo
  );
}

/**
 * Prefixes incoming text with `[TAG_SAYA]` / `[REPLY_SAYA]` when the message mentions
 * or replies directly to one of the watcher owner's own JIDs (phone JID or LID).
 * Exported strictly for unit testing.
 */
export function annotateDirectTag(
  text: string,
  content: proto.IMessage,
  selfJids: Iterable<string>,
): string {
  if (!text) return text;
  const normalizedSelf = new Set<string>();
  for (const jid of selfJids) {
    const clean = normalizeJid(jid);
    if (clean) normalizedSelf.add(clean);
  }
  if (normalizedSelf.size === 0) return text;

  const ctx = getContextInfo(content);
  if (!ctx) return text;

  const markers: string[] = [];
  const mentioned = Array.isArray(ctx.mentionedJid) ? ctx.mentionedJid : [];
  if (mentioned.some((jid) => normalizedSelf.has(normalizeJid(jid)))) {
    markers.push("[TAG_SAYA]");
  }

  if (ctx.participant && normalizedSelf.has(normalizeJid(ctx.participant))) {
    markers.push("[REPLY_SAYA]");
  }

  return markers.length > 0 ? `${markers.join(" ")} ${text}` : text;
}

function extractPayload(content: proto.IMessage): {
  text: string;
  mediaType?: IncomingMessage["mediaType"];
  mediaFilename?: string;
  imageMime?: string;
  imageLengthBytes?: number | null;
} | null {
  if (content.conversation) {
    return { text: content.conversation };
  }
  if (content.extendedTextMessage?.text) {
    return { text: content.extendedTextMessage.text };
  }
  if (content.imageMessage) {
    const caption = content.imageMessage.caption?.trim() ?? "";
    return {
      text: caption ? `[Gambar] ${caption}` : "[Gambar]",
      mediaType: "image",
      imageMime: content.imageMessage.mimetype ?? "",
      imageLengthBytes: getFileLengthBytes(content.imageMessage.fileLength),
    };
  }
  if (content.videoMessage) {
    const caption = content.videoMessage.caption?.trim() ?? "";
    return {
      text: caption ? `[Video] ${caption}` : "[Video]",
      mediaType: "video",
    };
  }
  if (content.audioMessage) {
    return {
      text: content.audioMessage.ptt ? "[Pesan Suara]" : "[Audio]",
      mediaType: "audio",
    };
  }
  if (content.stickerMessage) {
    return { text: "[Stiker]", mediaType: "sticker" };
  }
  if (content.documentMessage) {
    const filename = content.documentMessage.fileName?.trim() || "tanpa-nama";
    const caption = content.documentMessage.caption?.trim() ?? "";
    return {
      text: caption ? `[Dokumen: ${filename}] ${caption}` : `[Dokumen: ${filename}]`,
      mediaType: "document",
      mediaFilename: filename,
    };
  }
  if (
    content.reactionMessage ||
    content.protocolMessage ||
    content.senderKeyDistributionMessage
  ) {
    return null;
  }
  return null;
}

/**
 * Strictly read-only WhatsApp WebSocket source powered by @whiskeysockets/baileys.
 * The Baileys socket instance lives purely inside this class and is never exported.
 */
export class BaileysWaSource implements MessageSource {
  private readonly options: WaSourceOptions;
  private sock: ReturnType<typeof makeWASocket> | null = null;
  private stopping = false;
  private reconnectAttempts = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private readonly groupNameCache = new Map<string, { name: string; expiresAt: number }>();

  constructor(options: WaSourceOptions) {
    this.options = options;
  }

  async start(): Promise<void> {
    this.stopping = false;
    mkdirSync(this.options.authDir, { recursive: true, mode: 0o700 });
    await this.connect();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const current = this.sock;
    this.sock = null;
    if (current) {
      try {
        current.end(undefined);
      } catch {
        // Ignore shutdown errors on closing socket.
      }
    }
  }

  private async connect(): Promise<void> {
    if (this.stopping) return;

    const { state, saveCreds } = await useMultiFileAuthState(this.options.authDir);
    const logger = createSilentLogger();

    let version: [number, number, number] | undefined;
    try {
      const latest = await fetchLatestBaileysVersion();
      version = latest.version;
    } catch {
      // Fallback to Baileys bundled protocol version if version fetch fails.
    }

    const rawSock = makeWASocket({
      ...(version ? { version } : {}),
      auth: state,
      logger: logger as never,
      markOnlineOnConnect: false,
      syncFullHistory: false,
      generateHighQualityLinkPreview: false,
      browser: ["wa-work-watcher", "Desktop", "1.0.0"],
    });

    const sock = applyReadOnlyGuards(rawSock);
    this.sock = sock;

    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        if (this.options.showQr) {
          console.log("[WA] Scan QR berikut dari WhatsApp -> Perangkat Tertaut:");
          qrcode.generate(qr, { small: true });
        } else {
          console.warn(
            "[WA] QR diperlukan tetapi SHOW_QR=false. Jalankan login manual dengan SHOW_QR=true.",
          );
          await this.safeAlert(
            "WA membutuhkan scan QR ulang. Set SHOW_QR=true lalu login manual lewat SSH.",
          );
        }
      }

      if (connection === "open") {
        this.reconnectAttempts = 0;
        console.log("[WA] Terhubung (strict read-only mode aktif).");
        if (this.options.listGroups) {
          await this.printParticipatingGroups(sock);
        }
      }

      if (connection === "close") {
        const statusCode = (lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)
          ?.output?.statusCode;

        if (this.stopping) return;

        if (statusCode === DisconnectReason.loggedOut) {
          console.error("[WA] Sesi logout (401). Berhenti auto-reconnect.");
          await this.safeAlert(
            "WhatsApp sesi logout (401). Hapus folder sesi lama lalu scan QR ulang via SSH.",
          );
          return;
        }

        if (statusCode === DisconnectReason.connectionReplaced) {
          console.error("[WA] Koneksi digantikan oleh sesi lain (440). Berhenti auto-reconnect.");
          await this.safeAlert(
            "WhatsApp koneksi digantikan sesi lain (440). Pastikan hanya 1 instance wa-work-watcher berjalan.",
          );
          return;
        }

        this.scheduleReconnect(statusCode === DisconnectReason.restartRequired ? 1_000 : undefined);
      }
    });

    sock.ev.on("messages.upsert", async ({ messages, type }) => {
      if (type !== "notify") return;
      for (const rawMsg of messages) {
        try {
          await this.handleMessage(rawMsg);
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          console.error(`[WA] Gagal memproses pesan masuk: ${reason}`);
        }
      }
    });
  }

  private scheduleReconnect(fixedDelayMs?: number): void {
    if (this.stopping || this.reconnectTimer) return;
    this.reconnectAttempts += 1;
    const delay =
      fixedDelayMs ??
      Math.min(2_000 * 2 ** (this.reconnectAttempts - 1), MAX_RECONNECT_DELAY_MS);
    console.warn(`[WA] Koneksi terputus. Reconnect dalam ${Math.round(delay / 1000)} detik...`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect().catch((err) => {
        const reason = err instanceof Error ? err.message : String(err);
        console.error(`[WA] Gagal reconnect: ${reason}`);
        this.scheduleReconnect();
      });
    }, delay);
  }

  private async printParticipatingGroups(sock: ReturnType<typeof makeWASocket>): Promise<void> {
    try {
      const groups = await sock.groupFetchAllParticipating();
      const entries = Object.values(groups)
        .map((g) => ({ id: g.id, name: g.subject?.trim() || g.id }))
        .sort((a, b) => a.name.localeCompare(b.name));

      console.log(`[GROUP] Ditemukan ${entries.length} grup:`);
      for (const entry of entries) {
        this.groupNameCache.set(entry.id, {
          name: entry.name,
          expiresAt: Date.now() + GROUP_CACHE_TTL_MS,
        });
        console.log(`[GROUP] ${entry.id} | ${entry.name}`);
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.warn(`[GROUP] Gagal mengambil daftar grup: ${reason}`);
    }
  }

  private async resolveChatName(chatId: string, pushName?: string | null): Promise<string> {
    if (chatId.endsWith("@g.us")) {
      const cached = this.groupNameCache.get(chatId);
      if (cached && cached.expiresAt > Date.now()) {
        return cached.name;
      }
      if (this.sock) {
        try {
          const meta = await this.sock.groupMetadata(chatId);
          const name = meta.subject?.trim() || chatId;
          this.groupNameCache.set(chatId, { name, expiresAt: Date.now() + GROUP_CACHE_TTL_MS });
          return name;
        } catch {
          return chatId;
        }
      }
    }
    return pushName?.trim() || chatId;
  }

  private async handleMessage(rawMsg: WAMessage): Promise<void> {
    const key = rawMsg.key;
    const chatId = key?.remoteJid;
    if (!chatId || !key.id) return;
    if (chatId === "status@broadcast" || chatId.endsWith("@newsletter")) return;

    const keyRecord = key as unknown as Record<string, unknown>;
    const altChatId =
      typeof keyRecord.remoteJidAlt === "string"
        ? keyRecord.remoteJidAlt
        : typeof keyRecord.senderPn === "string"
          ? keyRecord.senderPn
          : undefined;

    const fromMe = Boolean(key.fromMe);
    const pushName = rawMsg.pushName?.trim() || undefined;
    const chatName = await this.resolveChatName(chatId, pushName);

    if (this.options.logChatIds) {
      const altInfo = altChatId ? ` (alt: ${altChatId})` : "";
      console.log(`[CHAT_ID] ${chatId}${altInfo} | ${chatName}`);
    }

    const content = unwrapMessageContent(rawMsg.message);
    if (!content) return;

    const payload = extractPayload(content);
    if (!payload) return;

    const selfJids: string[] = [];
    const user = this.sock?.user as { id?: string; lid?: string } | undefined;
    if (user?.id) selfJids.push(user.id);
    if (user?.lid) selfJids.push(user.lid);

    const text = fromMe ? payload.text : annotateDirectTag(payload.text, content, selfJids);

    const senderId = key.participant ?? (fromMe ? "me" : chatId);
    const senderName = fromMe ? "Saya" : pushName || senderId;

    if (!this.options.shouldProcessChat(chatId, altChatId)) {
      if (!fromMe && this.options.onNonWhitelistedMessage) {
        await this.options.onNonWhitelistedMessage({
          id: key.id,
          chatId,
          altChatId,
          chatName,
          senderId,
          senderName,
          fromMe: false,
          timestamp: toTimestampMs(rawMsg.messageTimestamp),
          text,
          mediaType: payload.mediaType,
          mediaFilename: payload.mediaFilename,
        });
      }
      return;
    }

    let image: IncomingImage | undefined;
    let imageNeedsManualCheck = false;

    if (payload.mediaType === "image" && !fromMe) {
      const mime = payload.imageMime?.split(";")[0]?.trim().toLowerCase() ?? "";
      const mimeAllowed = ALLOWED_IMAGE_MIMES.has(mime);
      const declaredSizeOk =
        payload.imageLengthBytes == null ||
        payload.imageLengthBytes <= this.options.maxImageBytes;

      if (!this.options.enableVision || !mimeAllowed || !declaredSizeOk) {
        imageNeedsManualCheck = true;
      } else {
        try {
          const downloaded = await downloadMediaMessage(
            rawMsg,
            "buffer",
            {},
            {
              logger: createSilentLogger() as never,
              reuploadRequest: () => Promise.reject(new Error("READ_ONLY_MODE: reupload blocked")),
            },
          );
          if (Buffer.isBuffer(downloaded) && downloaded.length > 0 && downloaded.length <= this.options.maxImageBytes) {
            image = { buffer: downloaded, mimeType: mime };
          } else {
            imageNeedsManualCheck = true;
          }
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          console.warn(`[WA] Gagal download gambar (fallback manual): ${reason}`);
          imageNeedsManualCheck = true;
        }
      }
    }

    await this.options.onMessage({
      id: key.id,
      chatId,
      altChatId,
      chatName,
      senderId,
      senderName,
      fromMe,
      timestamp: toTimestampMs(rawMsg.messageTimestamp),
      text,
      mediaType: payload.mediaType,
      mediaFilename: payload.mediaFilename,
      image,
      imageNeedsManualCheck: imageNeedsManualCheck || undefined,
    });
  }

  private async safeAlert(message: string): Promise<void> {
    if (!this.options.onDisconnectAlert) return;
    try {
      await this.options.onDisconnectAlert(message);
    } catch {
      // Avoid crashing during disconnect alert handling.
    }
  }
}

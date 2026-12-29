import { formatLocalTime } from "./filter.js";
import type { DigestItem } from "./types.js";

const TELEGRAM_MAX_CHARS = 4000;
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_RETRIES = 2;

export interface TelegramOptions {
  botToken: string;
  chatId: string;
  timezone: string;
  fetchFn?: typeof fetch;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function formatEntryBlock(item: DigestItem, timezone: string): string {
  const timeStr = formatLocalTime(item.messageTimestamp, timezone);
  const replyBadge = item.needsReply ? " • Perlu dibalas" : "";
  const isGroup =
    item.chatId.endsWith("@g.us") || item.chatName.trim() !== item.senderName.trim();

  const metaLines = isGroup
    ? [
        `Grup: <b>${escapeHtml(item.chatName)}</b>`,
        `Dari: ${escapeHtml(item.senderName)} • ${escapeHtml(timeStr)} WITA${replyBadge}`,
      ]
    : [`Dari: <b>${escapeHtml(item.senderName)}</b> • ${escapeHtml(timeStr)} WITA${replyBadge}`];

  const sections = [
    metaLines.join("\n"),
    `<b>Ringkasan</b>\n${escapeHtml(item.summary)}`,
  ];

  if (item.imageNote) {
    sections.push(`<b>Gambar</b>\n<i>${escapeHtml(item.imageNote)}</i>`);
  }
  if (item.needsManualCheck) {
    sections.push(`<b>Catatan</b>\n⚠️ <i>Perlu cek manual di WhatsApp</i>`);
  }
  if (item.suggestedAction) {
    sections.push(`<b>Solusi</b>\n${escapeHtml(item.suggestedAction)}`);
  }
  if (item.replyDraft) {
    sections.push(
      `<b>Draft balasan</b> <i>(tap untuk copy)</i>\n<code>${escapeHtml(item.replyDraft)}</code>`,
    );
  }

  return sections.join("\n\n");
}

function chunkBlocks(header: string, blocks: string[], separator: string = "\n\n"): string[] {
  const chunks: string[] = [];
  let current = header;

  for (const block of blocks) {
    const joiner = current === header ? "\n\n" : separator;
    const candidate = `${current}${joiner}${block}`;
    if (candidate.length <= TELEGRAM_MAX_CHARS) {
      current = candidate;
      continue;
    }

    if (current !== header) {
      chunks.push(current);
      current = block.length <= TELEGRAM_MAX_CHARS ? block : `${block.slice(0, TELEGRAM_MAX_CHARS - 20)}…`;
    } else {
      chunks.push(
        candidate.length <= TELEGRAM_MAX_CHARS
          ? candidate
          : `${candidate.slice(0, TELEGRAM_MAX_CHARS - 20)}…`,
      );
      current = "";
    }
  }

  if (current) {
    chunks.push(current);
  }
  return chunks;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class TelegramNotifier {
  private readonly options: TelegramOptions;
  private readonly fetchFn: typeof fetch;

  constructor(options: TelegramOptions) {
    this.options = options;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async sendUrgent(item: DigestItem): Promise<void> {
    const header = "🚨 <b>URGENT</b>";
    const text = `${header}\n${formatEntryBlock(item, this.options.timezone)}`;
    await this.sendHtml(text);
  }

  async sendWorkAlert(item: DigestItem): Promise<void> {
    const header = "📌 <b>KERJA</b>";
    const text = `${header}\n${formatEntryBlock(item, this.options.timezone)}`;
    await this.sendHtml(text);
  }

  async sendDigest(items: DigestItem[]): Promise<void> {
    if (items.length === 0) return;
    const header = `📋 <b>DIGEST KERJA</b> (${items.length} pesan)`;
    const blocks = items.map((item) => formatEntryBlock(item, this.options.timezone));
    const chunks = chunkBlocks(header, blocks, "\n\n──────────\n\n");
    for (const chunk of chunks) {
      await this.sendHtml(chunk);
    }
  }

  async sendSystemAlert(message: string): Promise<void> {
    await this.sendHtml(`⚠️ <b>wa-work-watcher</b>\n${escapeHtml(message)}`);
  }

  private async sendHtml(htmlText: string): Promise<void> {
    const url = `https://api.telegram.org/bot${this.options.botToken}/sendMessage`;

    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

      try {
        const response = await this.fetchFn(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chat_id: this.options.chatId,
            text: htmlText,
            parse_mode: "HTML",
            disable_web_page_preview: true,
          }),
          signal: controller.signal,
        });

        if (response.ok) return;

        if ((response.status === 429 || response.status >= 500) && attempt < MAX_RETRIES) {
          let waitMs = 1_000 * 2 ** attempt;
          if (response.status === 429) {
            try {
              const body = (await response.json()) as { parameters?: { retry_after?: number } };
              const retryAfterSec = body.parameters?.retry_after;
              if (typeof retryAfterSec === "number" && retryAfterSec > 0) {
                waitMs = Math.min(retryAfterSec * 1000, 10_000);
              }
            } catch {
              // Keep exponential backoff delay.
            }
          }
          await sleep(waitMs);
          continue;
        }

        const errBody = await response.text().catch(() => "");
        throw new Error(`Telegram HTTP ${response.status}: ${errBody.slice(0, 200)}`);
      } catch (err) {
        if (attempt >= MAX_RETRIES) throw err;
        await sleep(1_000 * 2 ** attempt);
      } finally {
        clearTimeout(timer);
      }
    }
  }
}

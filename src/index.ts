import "dotenv/config";
import { classifyConversation } from "./classifier.js";
import { loadKnowledgeBase, loadRoleContext, selectRelevantKnowledge } from "./knowledge.js";
import {
  hasReviewKeyword,
  hasUrgentKeyword,
  isDigestWindowOpen,
  isIgnoredSuggestion,
  isInternalChat,
  isMentionOnlyChat,
  isSensitiveMessage,
  loadConfig,
  loadWhitelistState,
  matchesFollowUpPattern,
  resolveWhitelistedId,
  saveWhitelistState,
  shouldTriggerMentionOnly,
} from "./filter.js";
import { Store } from "./store.js";
import { buildBedsheroHandoffPrompt, TelegramNotifier } from "./telegram.js";
import type { DigestItem, IncomingImage, IncomingMessage } from "./types.js";
import { BaileysWaSource } from "./wa-source.js";

interface PendingChatState {
  chatName: string;
  senderName: string;
  latestMessageId: string;
  latestMessageText: string;
  latestTimestamp: number;
  urgentKeywordHit: boolean;
  /** At most 1 RAM image buffer kept per chat; always cleared right before/after classification. */
  image?: IncomingImage;
  imageMessageId?: string;
  imageCaption?: string;
  imageNeedsManualCheck: boolean;
}

function parseBoolEnv(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  return raw.trim().toLowerCase() === "true" || raw.trim() === "1";
}

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

async function main(): Promise<void> {
  const configPath = process.env.CONFIG_PATH?.trim() || "./config.json";
  const dbPath = process.env.DB_PATH?.trim() || "./data/watcher.db";
  const authDir = process.env.AUTH_DIR?.trim() || "./auth_info";
  const knowledgeDir = process.env.KNOWLEDGE_DIR?.trim() || "./knowledge";

  const config = loadConfig(configPath);
  const { state: whitelistState, migrated } = loadWhitelistState(config.whitelistFile, {
    whitelist: config.whitelist,
    ignoredSuggestions: config.ignoredSuggestions,
    internalChats: config.internalChats,
  });
  config.whitelist = whitelistState.whitelist;
  config.ignoredSuggestions = whitelistState.ignoredSuggestions;
  config.internalChats = whitelistState.internalChats;
  const extraFollowUpPatterns = whitelistState.extraFollowUpPatterns ?? [];
  if (extraFollowUpPatterns.length > 0) {
    config.followUpPatterns = Array.from(
      new Set([...config.followUpPatterns, ...extraFollowUpPatterns]),
    );
  }
  const mentionOnlyChats = whitelistState.mentionOnlyChats ?? [];
  const myAliases = whitelistState.myAliases ?? [];
  const privateMentionBypass = whitelistState.mentionBypassKeywords ?? [];
  const combinedMentionBypass = Array.from(
    new Set([...config.mentionBypassKeywords, ...privateMentionBypass]),
  );
  if (migrated) {
    console.log(
      `[WHITELIST] Migrasi awal ke ${config.whitelistFile} (${config.whitelist.length} whitelist, ${config.ignoredSuggestions.length} diabaikan).`,
    );
  }

  const enableVision = parseBoolEnv("ENABLE_VISION", true);
  const logChatIds = parseBoolEnv("LOG_CHAT_IDS", false);
  const listGroups = parseBoolEnv("LIST_GROUPS", false);
  const showQr = parseBoolEnv("SHOW_QR", false);

  const aiBaseUrl = requireEnv("AI_BASE_URL");
  const aiApiKey = requireEnv("AI_API_KEY");
  const aiModel = requireEnv("AI_MODEL");
  const telegramBotToken = requireEnv("TELEGRAM_BOT_TOKEN");
  const telegramChatId = requireEnv("TELEGRAM_CHAT_ID");

  if (config.whitelist.length === 0) {
    console.warn(
      "[BOOT] Whitelist di config.json masih kosong. Tidak ada pesan yang akan disimpan/dianalisis.",
    );
    if (logChatIds) {
      console.log("[BOOT] LOG_CHAT_IDS=true aktif — chatId yang masuk akan dicetak ke log.");
    }
  }

  const store = new Store(dbPath);
  store.prune(config.bufferMaxPerChat, config.retentionDays);

  const knowledgeBase = loadKnowledgeBase(knowledgeDir);
  if (knowledgeBase.fileCount > 0) {
    console.log(
      `[KNOWLEDGE] Memuat ${knowledgeBase.fileCount} file docs (${knowledgeBase.sections.length} section) dari ${knowledgeDir}.`,
    );
  }
  const roleContext = loadRoleContext(knowledgeDir);
  if (roleContext) {
    console.log(`[ROLE] Memuat konteks peran dari ${knowledgeDir}/_role.md (${roleContext.length} chars).`);
  }
  const effectiveWorkContext =
    [config.workContext, roleContext].filter(Boolean).join("\n\n") || undefined;

  const telegram = new TelegramNotifier({
    botToken: telegramBotToken,
    chatId: telegramChatId,
    timezone: config.timezone,
  });

  const pendingStates = new Map<string, PendingChatState>();
  const debounceTimers = new Map<string, NodeJS.Timeout>();
  const activeRuns = new Map<string, Promise<void>>();
  const rerunRequested = new Set<string>();
  const reviewCooldowns = new Map<string, number>();
  const REVIEW_COOLDOWN_MS = 6 * 60 * 60 * 1000;
  let lastDigestFlushMs = 0;

  function clearDebounce(chatId: string): void {
    const timer = debounceTimers.get(chatId);
    if (timer) {
      clearTimeout(timer);
      debounceTimers.delete(chatId);
    }
  }

  function formatImageCaption(text: string): string {
    return text.replace(/^\[Gambar\]\s*/, "").trim();
  }

  function scheduleClassify(chatId: string, immediate: boolean): void {
    clearDebounce(chatId);
    if (immediate) {
      void triggerClassify(chatId);
      return;
    }
    const timer = setTimeout(() => {
      debounceTimers.delete(chatId);
      void triggerClassify(chatId);
    }, config.debounceSeconds * 1000);
    debounceTimers.set(chatId, timer);
  }

  function triggerClassify(chatId: string): Promise<void> {
    if (activeRuns.has(chatId)) {
      rerunRequested.add(chatId);
      return activeRuns.get(chatId)!;
    }

    const run = processChat(chatId)
      .catch((err) => {
        const reason = err instanceof Error ? err.message : String(err);
        console.error(`[CLASSIFY] Error pada ${chatId}: ${reason}`);
      })
      .finally(() => {
        activeRuns.delete(chatId);
        if (rerunRequested.delete(chatId) && pendingStates.has(chatId)) {
          void triggerClassify(chatId);
        }
      });

    activeRuns.set(chatId, run);
    return run;
  }

  async function processChat(chatId: string): Promise<void> {
    const state = pendingStates.get(chatId);
    if (!state) return;
    pendingStates.delete(chatId);

    // Grab and immediately clear image buffer reference so GC can reclaim RAM right away.
    let image = state.image;
    state.image = undefined;

    try {
      // Save tokens if the user already replied after the triggering message arrived.
      const latest = store.getLatestMessage(chatId);
      if (!latest || latest.fromMe) {
        return;
      }

      const context = store.getRecentMessages(chatId, config.contextLimit);
      const isWhitelistedChat = resolveWhitelistedId(config, chatId) !== null;
      const isFollowUpChat = !isWhitelistedChat && store.getActiveFollowUp(chatId) !== null;
      const chatType = isInternalChat(config, chatId)
        ? "internal"
        : isFollowUpChat
          ? "followup"
          : "client";
      const knowledgeSnippet = selectRelevantKnowledge(
        knowledgeBase,
        state.chatName,
        context.filter((m) => !m.fromMe).map((m) => m.text),
      );
      const result = await classifyConversation(
        {
          chatName: state.chatName,
          messages: context,
          image,
          urgentKeywordHit: state.urgentKeywordHit,
          imageNeedsManualCheck: state.imageNeedsManualCheck,
          knowledgeSnippet: knowledgeSnippet || undefined,
          chatType,
        },
        {
          baseUrl: aiBaseUrl,
          apiKey: aiApiKey,
          model: aiModel,
          enableVision,
          workContext: effectiveWorkContext,
        },
      );

      // Update stored placeholder with concise text description only (never binary buffer).
      if (state.imageMessageId && result.image_note) {
        const caption = state.imageCaption ?? "";
        const noteText = caption
          ? `[Gambar: ${result.image_note}] ${caption}`
          : `[Gambar: ${result.image_note}]`;
        store.updateMessageText(state.imageMessageId, chatId, noteText);
      }

      if (!result.is_work || result.urgency === "ignore") {
        return;
      }

      const needsManualCheck = Boolean(result.needs_manual_check || state.imageNeedsManualCheck);
      const alertItem: DigestItem = {
        id: 0,
        chatId,
        chatName: state.chatName,
        senderName: state.senderName,
        urgency: result.urgency,
        chatType,
        needsReply: result.needs_reply,
        summary: result.summary,
        imageNote: result.image_note,
        suggestedAction: result.suggested_action,
        replyDraft: result.reply_draft,
        needsManualCheck,
        messageTimestamp: state.latestTimestamp,
        createdAt: Date.now(),
      };

      const inWorkHours = isDigestWindowOpen(new Date(), config);
      const canSendUrgentNow =
        result.urgency === "urgent" && (!config.urgentRespectsWorkHours || inWorkHours);
      const canSendNormalRealtime =
        result.urgency === "normal" && config.normalRealtimeInWorkHours && inWorkHours;

      if (result.needs_bedshero_check && (canSendUrgentNow || canSendNormalRealtime)) {
        const promptText = buildBedsheroHandoffPrompt({
          chatName: state.chatName,
          senderName: state.senderName,
          chatType,
          messageTimestamp: state.latestTimestamp,
          timezone: config.timezone,
          summary: result.summary,
          checkFocus: result.bedshero_check_focus,
          suggestedAction: result.suggested_action,
          imageNote: result.image_note,
          recentMessages: context,
        });
        alertItem.handoffId = store.createHandoff({
          chatId,
          chatName: state.chatName,
          senderName: state.senderName,
          summary: result.summary,
          suggestedAction: result.suggested_action,
          checkFocus: result.bedshero_check_focus,
          promptText,
        });
      }

      if (canSendUrgentNow) {
        try {
          if (chatType === "followup") {
            await telegram.sendFollowUpAlert(alertItem, true);
          } else {
            await telegram.sendUrgent(alertItem);
          }
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          console.error(`[TELEGRAM] Gagal kirim alert urgent, masuk antrian digest: ${reason}`);
          store.enqueueDigest(alertItem);
        }
        return;
      }

      if (canSendNormalRealtime) {
        try {
          if (chatType === "followup") {
            await telegram.sendFollowUpAlert(alertItem, false);
          } else {
            await telegram.sendWorkAlert(alertItem);
          }
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          console.error(`[TELEGRAM] Gagal kirim alert kerja, masuk antrian digest: ${reason}`);
          store.enqueueDigest(alertItem);
        }
        return;
      }

      store.enqueueDigest(alertItem);
    } finally {
      image = undefined;
    }
  }

  async function flushDigestIfDue(): Promise<void> {
    const now = new Date();
    if (!isDigestWindowOpen(now, config)) return;

    const intervalMs = config.digestIntervalMinutes * 60 * 1000;
    if (lastDigestFlushMs > 0 && now.getTime() - lastDigestFlushMs < intervalMs) {
      return;
    }

    const pending = store.getPendingDigest();
    if (pending.length === 0) return;

    try {
      await telegram.sendDigest(pending);
      store.markDigestSent(
        pending.map((item) => item.id),
        now.getTime(),
      );
      lastDigestFlushMs = now.getTime();
      console.log(`[DIGEST] Terkirim ${pending.length} item ke Telegram.`);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.error(`[DIGEST] Gagal kirim digest (akan dicoba lagi): ${reason}`);
    }
  }

  function handleIncomingMessage(msg: IncomingMessage): void {
    const whitelistedId = resolveWhitelistedId(config, msg.chatId, msg.altChatId);
    const activeFollowUp = whitelistedId ? null : store.getActiveFollowUp(msg.chatId, msg.altChatId);
    const canonicalChatId = whitelistedId ?? activeFollowUp?.chatId ?? null;
    if (!canonicalChatId) return;

    if (isSensitiveMessage(config, msg.text)) {
      console.log(`[FILTER] Pesan sensitif diabaikan pada ${canonicalChatId}.`);
      return;
    }

    // Always persist text/placeholder immediately (never binary image buffer).
    store.saveIncomingMessage(msg, canonicalChatId);

    // Token saver: if user replied, cancel pending debounce/classification & clear stale unsent digest items.
    if (msg.fromMe) {
      clearDebounce(canonicalChatId);
      pendingStates.delete(canonicalChatId);
      rerunRequested.delete(canonicalChatId);
      const cleared = store.clearPendingDigestForChat(canonicalChatId);
      if (cleared > 0) {
        console.log(`[REPLY] ${cleared} item digest lama dibatalkan karena sudah dibalas.`);
      }
      return;
    }

    const keywordHit = hasUrgentKeyword(config, msg.text);
    const existing = pendingStates.get(canonicalChatId);

    // Deterministic gate for shared brand groups (e.g. DjituHS): keep saving to SQLite
    // for context, but skip AI/Telegram unless tagged, replied to, named, or matching narrow web keywords.
    if (isMentionOnlyChat({ mentionOnlyChats }, canonicalChatId, msg.altChatId)) {
      const matched = shouldTriggerMentionOnly(msg.text, myAliases, combinedMentionBypass);
      if (!matched && !existing) {
        return;
      }
    }

    const nextState: PendingChatState = {
      chatName: msg.chatName,
      senderName: msg.senderName,
      latestMessageId: msg.id,
      latestMessageText: msg.text,
      latestTimestamp: msg.timestamp,
      urgentKeywordHit: Boolean(existing?.urgentKeywordHit || keywordHit),
      image: msg.image ?? existing?.image,
      imageMessageId: msg.image ? msg.id : existing?.imageMessageId,
      imageCaption: msg.image ? formatImageCaption(msg.text) : existing?.imageCaption,
      imageNeedsManualCheck: Boolean(
        existing?.imageNeedsManualCheck || msg.imageNeedsManualCheck,
      ),
    };

    pendingStates.set(canonicalChatId, nextState);

    // Urgent keyword bypasses debounce but STILL runs through AI classification.
    scheduleClassify(canonicalChatId, keywordHit);
  }

  async function handleNonWhitelistedMessage(msg: Omit<IncomingMessage, "image">): Promise<void> {
    if (isSensitiveMessage(config, msg.text)) return;

    // Auto-track outgoing follow-up messages (e.g., domain/website renewal) temporarily.
    if (msg.fromMe) {
      if (!matchesFollowUpPattern(config, msg.text)) return;
      const expiresAt = Date.now() + config.followUpDays * 24 * 60 * 60 * 1000;
      store.upsertFollowUp({
        chatId: msg.chatId,
        altChatId: msg.altChatId,
        chatName: msg.chatName,
        expiresAt,
      });
      store.saveIncomingMessage(msg, msg.chatId);
      console.log(
        `[FOLLOWUP] Auto-track ${msg.chatId} (${msg.chatName}) selama ${config.followUpDays} hari.`,
      );
      return;
    }

    if (isIgnoredSuggestion(config, msg.chatId, msg.altChatId)) return;

    const matchTarget = `${msg.chatName}\n${msg.text}`;
    if (!hasReviewKeyword(config, matchTarget)) return;

    const lastSent = reviewCooldowns.get(msg.chatId) ?? 0;
    if (Date.now() - lastSent < REVIEW_COOLDOWN_MS) return;
    reviewCooldowns.set(msg.chatId, Date.now());

    try {
      await telegram.sendReviewPrompt({
        chatId: msg.chatId,
        chatName: msg.chatName,
        senderName: msg.senderName,
        snippet: msg.text,
        timestamp: msg.timestamp,
      });
      console.log(`[REVIEW] Saran whitelist dikirim untuk ${msg.chatId} (${msg.chatName}).`);
    } catch (err) {
      reviewCooldowns.delete(msg.chatId);
      const reason = err instanceof Error ? err.message : String(err);
      console.warn(`[REVIEW] Gagal kirim kartu review: ${reason}`);
    }
  }

  async function handleWhitelistAction(
    action: "add" | "internal" | "ignore" | "followup_done" | "followup_whitelist",
    targetChatId: string,
  ): Promise<string> {
    if (action === "followup_done") {
      store.deleteFollowUp(targetChatId);
      console.log(`[FOLLOWUP] Ditandai selesai via Telegram: ${targetChatId}`);
      return "✅ Follow-up selesai";
    }

    if (action === "add" || action === "internal" || action === "followup_whitelist") {
      if (!config.whitelist.includes(targetChatId)) {
        config.whitelist.push(targetChatId);
      }
      if (action === "internal" && !config.internalChats.includes(targetChatId)) {
        config.internalChats.push(targetChatId);
      }
      config.ignoredSuggestions = config.ignoredSuggestions.filter((id) => id !== targetChatId);
      store.deleteFollowUp(targetChatId);
      reviewCooldowns.delete(targetChatId);
      saveWhitelistState(config.whitelistFile, {
        whitelist: config.whitelist,
        ignoredSuggestions: config.ignoredSuggestions,
        internalChats: config.internalChats,
        extraFollowUpPatterns,
        mentionOnlyChats,
        myAliases,
        mentionBypassKeywords: privateMentionBypass,
      });
      if (action === "internal") {
        console.log(`[WHITELIST] Ditambahkan sebagai INTERNAL via Telegram: ${targetChatId}`);
        return "👥 Ditambahkan sebagai Internal Tim";
      }
      if (action === "followup_whitelist") {
        console.log(`[FOLLOWUP] Dipindahkan ke whitelist via Telegram: ${targetChatId}`);
        return "✅ Dipindahkan ke whitelist";
      }
      console.log(`[WHITELIST] Ditambahkan via Telegram: ${targetChatId}`);
      return "✅ Ditambahkan ke whitelist";
    }

    if (!config.ignoredSuggestions.includes(targetChatId)) {
      config.ignoredSuggestions.push(targetChatId);
    }
    reviewCooldowns.delete(targetChatId);
    saveWhitelistState(config.whitelistFile, {
      whitelist: config.whitelist,
      ignoredSuggestions: config.ignoredSuggestions,
      internalChats: config.internalChats,
      extraFollowUpPatterns,
      mentionOnlyChats,
      myAliases,
      mentionBypassKeywords: privateMentionBypass,
    });
    console.log(`[WHITELIST] Diabaikan via Telegram: ${targetChatId}`);
    return "🙈 Diabaikan";
  }

  const waSource = new BaileysWaSource({
    authDir,
    enableVision,
    maxImageBytes: config.maxImageBytes,
    logChatIds,
    listGroups,
    showQr,
    shouldProcessChat: (chatId, altChatId) =>
      resolveWhitelistedId(config, chatId, altChatId) !== null ||
      store.getActiveFollowUp(chatId, altChatId) !== null,
    onMessage: handleIncomingMessage,
    onNonWhitelistedMessage: handleNonWhitelistedMessage,
    onDisconnectAlert: (text) => telegram.sendSystemAlert(text),
  });

  async function handleAntigravityPrompt(handoffId: number): Promise<string | null> {
    const handoff = store.getHandoff(handoffId);
    if (!handoff) {
      console.log(`[HANDOFF] Konteks #${handoffId} tidak ditemukan/kedaluwarsa.`);
      return null;
    }
    console.log(`[HANDOFF] Prompt Antigravity dikirim untuk #${handoffId} (${handoff.chatName}).`);
    return handoff.promptText;
  }

  telegram.startCallbackPolling(handleWhitelistAction, handleAntigravityPrompt);

  const digestTimer = setInterval(() => {
    void flushDigestIfDue();
  }, 60_000);

  const pruneTimer = setInterval(() => {
    try {
      store.prune(config.bufferMaxPerChat, config.retentionDays);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.error(`[STORE] Gagal prune: ${reason}`);
    }
  }, 6 * 60 * 60 * 1000);

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[SHUTDOWN] Menerima ${signal}, menutup service...`);
    clearInterval(digestTimer);
    clearInterval(pruneTimer);
    for (const timer of debounceTimers.values()) {
      clearTimeout(timer);
    }
    debounceTimers.clear();
    pendingStates.clear();
    telegram.stopCallbackPolling();
    await waSource.stop();
    store.close();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  console.log(
    `[BOOT] wa-work-watcher aktif | model=${aiModel} | vision=${enableVision} | tz=${config.timezone}`,
  );
  await waSource.start();
}

main().catch((err) => {
  console.error("[FATAL]", err instanceof Error ? err.message : err);
  process.exit(1);
});

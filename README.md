# wa-work-watcher

Monitor WhatsApp pribadi secara **strictly read-only** di VPS Ubuntu headless, klasifikasi konteks percakapan + screenshot (opsional) dengan AI OpenAI-compatible, lalu kirim notifikasi (beserta **solusi & draft balasan siap copy-paste**) ke **Telegram Bot**.

## Fitur Utama
- **Strictly Read-Only:** `sock` Baileys terisolasi di `src/wa-source.ts` (tidak pernah di-export). `markOnlineOnConnect: false`, serta `sendMessage`, `readMessages`, `sendPresenceUpdate`, dan `relayMessage` dikunci untuk `throw READ_ONLY_MODE`.
- **Hemat Token (`fromMe`):** Balasan kamu sendiri di chat whitelist tetap disimpan ke konteks SQLite, membatalkan debounce/klasifikasi tertunda, dan menghapus antrian digest lama agar tidak membuang token AI atau mengirim pengingat basi.
- **Vision Once → Simpan Sebagai Teks:** Screenshot JPEG/PNG/WebP `≤ 3 MB` diunduh sementara ke RAM, dikirim sekali ke AI vision, lalu `Buffer` langsung dibuang dan hanya ringkasan teks `image_note` yang disimpan di SQLite.
- **Routing Hybrid (WITA / `Asia/Makassar`):**
  - `urgent` → langsung ke Telegram **24/7**. Keyword kritis di `config.json` **bypass debounce 45 detik**, tapi tetap lewat AI.
  - `normal` → antrian digest SQLite, dikirim **1 rangkuman setiap 10 menit pada Senin–Jumat 09:00–18:00 WITA**. Di luar jam/hari kerja tetap mengantre sampai 09:00 WITA hari kerja berikutnya.
  - `ignore` / bukan kerja → diam.
- **Solusi & Draft Balasan:** AI menghasilkan `suggested_action` dan `reply_draft` dalam tag `<code>` HTML Telegram (tap 1× di HP untuk langsung copy).

> **Catatan protokol:** Delivery ACK teknis multi-device tetap dikirim otomatis oleh server/protokol WhatsApp (bukan centang biru / read receipt).

---

## 1. Preflight Check di VPS Ubuntu (`kruzz`)

Baileys v7 membutuhkan **Node.js ≥ 20** (beberapa sub-dependensi menyarankan **Node 22.18+ LTS**). `better-sqlite3` adalah native addon sehingga mungkin butuh build tools jika prebuild tidak tersedia.

```bash
node -v
npm -v
which python3 gcc g++ || sudo apt update && sudo apt install -y build-essential python3
```

---

## 2. Setup Proyek & Permission (`chmod 700` / `600`)

```bash
cd /home/kruzz/wa-work-watcher
npm install
npm run build

cp .env.example .env
mkdir -p auth_info data
chmod 700 auth_info data
chmod 600 .env config.json
```

Isi `.env`:
- Buat bot lewat `@BotFather`, lalu kirim `/start` sekali ke bot dari akun Telegram pribadimu.
- Isi `TELEGRAM_BOT_TOKEN` dan `TELEGRAM_CHAT_ID` pribadi.
- Isi `AI_BASE_URL`, `AI_API_KEY`, dan `AI_MODEL` (DeepSeek: `deepseek-flash` untuk dukungan vision).

---

## 3. Scan QR & Cari `chatId` Whitelist via SSH

1. Set sementara di `.env`:
   ```env
   SHOW_QR=true
   LOG_CHAT_IDS=true
   ```
2. Jalankan manual dari SSH:
   ```bash
   npm start
   ```
3. Scan QR dari WhatsApp → **Perangkat Tertaut**.
4. Minta/tunggu pesan masuk di grup atau DM kerja — terminal akan mencetak:
   ```
   [CHAT_ID] 1203630xxxx@g.us | Tim Backend
   [CHAT_ID] 1234567890@lid (alt: 62812xxxx@s.whatsapp.net) | Pak Budi
   ```
   Salin ID tersebut ke `whitelist` di `config.json`. (Jika ada `alt`, cukup salah satu; bot otomatis menyatukannya.)
5. Hentikan proses (`Ctrl+C`), amankan permission file sesi & SQLite:
   ```bash
   chmod 700 auth_info data
   chmod 600 auth_info/* data/* 2>/dev/null || true
   ```
6. Kembalikan di `.env`:
   ```env
   SHOW_QR=false
   LOG_CHAT_IDS=false
   ```

---

## 4. Deploy sebagai `systemd` Service

Pastikan `ExecStart` di `deploy/wa-watcher.service` sesuai path `which node` di VPS (mis. `/usr/bin/node`).

```bash
sudo cp deploy/wa-watcher.service /etc/systemd/system/wa-watcher.service
sudo systemctl daemon-reload
sudo systemctl enable --now wa-watcher
sudo systemctl status wa-watcher
journalctl -u wa-watcher -f
```

Service memakai `MemoryMax=300M` dan `UMask=0077` agar file SQLite (`.db`, `.db-wal`, `.db-shm`) dan file sesi Baileys yang baru dibuat otomatis berizin ketat.

---

## 5. Tambah Docs Referensi Sistem di VPS (Opsional, Hemat Token)

Simpan dokumentasi Markdown (`.md`) sistem internal (mis. Bedshero PMS & Billing, atau sistem lain di masa depan) di folder `knowledge/` pada VPS. Folder ini ada di `.gitignore` agar dokumen internal tidak ikut masuk Git.

- Bot hanya menyisipkan **bagian (section) yang relevan** berdasarkan nama grup & isi pesan (maks. ~3200 karakter ≈ ~800 token). Chat biasa/di luar topik mengirim **0 token docs tambahan**.
- Dokumen teknis/API (`*api-guide*`, `BEDSHERO_PMS.md`) hanya disertakan jika pesan menyebut kata teknis seperti `api`, `endpoint`, `500`, `401`, `404`, `webhook`, atau `json`.

```bash
# Di VPS
mkdir -p ~/wa-work-watcher/knowledge
chmod 700 ~/wa-work-watcher/knowledge

# Dari laptop (PowerShell), upload file .md Bedshero
scp "C:\Users\Hinoarashi\Documents\Me\Work\Djitugo\BEDSHERO_PMS.md" "C:\Users\Hinoarashi\Documents\Me\Work\Djitugo\docs\*.md" kruzz@<IP_VPS>:/home/kruzz/wa-work-watcher/knowledge/

# Kunci permission di VPS & restart
chmod 600 ~/wa-work-watcher/knowledge/*.md
```

*(Untuk menambah sistem baru nanti, cukup taruh file `<nama-sistem>.md` baru di `knowledge/` lalu restart bot — nol ubah kode.)*

---

## 6. Ganti Provider AI (DeepSeek → Gemini)

Cukup ubah 3 baris di `.env` lalu `sudo systemctl restart wa-watcher` (nol ubah kode):

```env
AI_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai/
AI_API_KEY=your_gemini_api_key
AI_MODEL=gemini-2.5-flash
```

---

## 7. Testing & Build Lokal

```bash
npm test
npm run build
```

# wa-work-watcher

Bot pemantau pesan WhatsApp pribadi yang berjalan **strictly read-only** di VPS Ubuntu headless. Bot membaca konteks percakapan (dan screenshot opsional) memakai AI OpenAI-compatible, lalu mengirim ringkasan, solusi, serta **draft balasan siap copy-paste** ke **Telegram Bot**.

> **Catatan keamanan & protokol:** Delivery ACK teknis multi-device tetap dikirim otomatis oleh server/protokol WhatsApp (bukan centang biru / *read receipt*). Bot tidak pernah mengirim pesan WhatsApp, tidak menyimpan `Buffer` gambar ke SQLite, dan tidak pernah mengirim chat di luar `whitelist` ke AI.

---

## Alur Kerja

```mermaid
flowchart LR
    WA["WhatsApp Masuk"] --> WL{"Ada di whitelist?"}
    WL -- "Tidak" --> RK{"Kena reviewKeywords lokal?"}
    RK -- "Ya" --> REV["Telegram: PERLU REVIEW + Tombol Whitelist"]
    RK -- "Tidak" --> DROP["Diabaikan (0 token)"]
    WL -- "Ya" --> SENS{"Regex OTP / Mutasi?"}
    SENS -- "Ya" --> DROP
    SENS -- "Tidak" --> DB["Simpan teks ke SQLite"]
    DB --> ME{"Pesan dari saya (fromMe)?"}
    ME -- "Ya" --> CANCEL["Batal debounce & hapus digest basi"]
    ME -- "Tidak" --> TRIG{"Keyword urgent?"}
    TRIG -- "Ya" --> AI["Klasifikasi AI + Docs Relevan"]
    TRIG -- "Tidak" --> DEB["Debounce 45 detik"] --> AI
    AI --> ROUTE{"Urgency & Jam Kerja WITA"}
    ROUTE -- "urgent (24/7)" --> TG_U["Telegram: URGENT"]
    ROUTE -- "normal (09-12, 13-18 Sen-Jum)" --> TG_W["Telegram: KERJA"]
    ROUTE -- "normal (di luar jam aktif)" --> Q["Antrian Digest SQLite"]
    ROUTE -- "ignore" --> DROP
```

## Fitur Utama

- **Strictly Read-Only:** `sock` Baileys terisolasi di `src/wa-source.ts` (tidak pernah di-export). `markOnlineOnConnect: false`, serta `sendMessage`, `readMessages`, `sendPresenceUpdate`, dan `relayMessage` dikunci agar melempar `READ_ONLY_MODE`.
- **Hemat Token (`fromMe`):** Balasanmu sendiri di chat whitelist tetap disimpan ke konteks, membatalkan klasifikasi tertunda, dan menghapus antrian digest lama untuk chat tersebut.
- **Vision Once (Simpan Teks Saja):** Screenshot JPEG/PNG/WebP `≤ 3 MB` diunduh sementara ke RAM, dikirim sekali ke AI vision, lalu `Buffer` langsung dibuang. SQLite hanya menyimpan deskripsi teks `image_note`.
- **Smart Knowledge Docs (`knowledge/`):** File `.md` internal hanya disisipkan **bagian (section) yang relevan** (maks. ~3.200 karakter ≈ ~800 token). Chat santai/di luar topik mengirim **0 token docs tambahan**.
- **Jadwal Hybrid WITA (`Asia/Makassar`):**
  - **`🚨 URGENT`** → langsung dikirim **24/7** (keyword kritis melewati debounce 45 detik, tetap lewat AI).
  - **`📌 KERJA`** → pesan kerja `normal` pada jam aktif (**Senin–Jumat, `09:00–12:00` & `13:00–18:00` WITA**) dikirim setelah debounce 45 detik.
  - **`📋 DIGEST KERJA`** → pesan `normal` di luar jam/hari kerja mengantre dan dikirim gabungan saat jam aktif berikutnya.
- **Solusi & Draft Balasan Siap Copy:** AI memberi `suggested_action` dan `reply_draft` (otomatis bernomor `1.`, `2.`, `3.` bila berupa langkah) di dalam tag `<code>` Telegram (tap 1× di HP untuk copy).
- **Review Whitelist Interaktif:** Chat belum whitelist yang memicu `reviewKeywords` lokal memunculkan kartu **`👀 PERLU REVIEW`** dengan tombol **`✅ Tambah Whitelist`** / **`❌ Abaikan`** (terkunci khusus `TELEGRAM_CHAT_ID` pemilik).

---

## Struktur Proyek

| Path | Peran |
| :--- | :--- |
| `src/types.ts` | Definisi tipe data bersama & kontrak `MessageSource` |
| `src/wa-source.ts` | Adapter Baileys (isolated read-only, QR, `LIST_GROUPS`, download gambar `≤ 3 MB`) |
| `src/filter.ts` | Whitelist (`@lid` + nomor), regex OTP/sensitif, keyword urgent/review, jam kerja WITA |
| `src/store.ts` | Database SQLite (`better-sqlite3`, teks saja, antrian digest, auto-prune) |
| `src/knowledge.ts` | Loader & pemilih section `.md` lokal yang hemat token |
| `src/classifier.ts` | Panggilan OpenAI-compatible `fetch()`, sanitizer JSON + retry 1×, fallback aman |
| `src/telegram.ts` | Pengirim notif HTML, chunking ≤ 4.000 karakter, long-polling tombol whitelist |
| `src/index.ts` | Orkestrator utama (debounce, routing jam kerja, timer digest & prune) |
| `src/smoke-test.ts` | Script CLI `npm run smoke` untuk uji API AI asli tanpa menyentuh WA/Telegram |
| `deploy/wa-watcher.service` | Unit `systemd` (`MemoryMax=300M`, `UMask=0077`, `ipv4first`) |
| `test/*.test.ts` | Unit test (`node --import tsx --test`) |

---

## 1. Prasyarat

- **Node.js ≥ 20** (disarankan **Node.js 22.18+ LTS**).
- **Git ≥ 2.42** jika meng-clone repo GitHub berformat **SHA-256**.
- **API Key AI:** DeepSeek (`deepseek-flash` untuk vision) atau Gemini.
- **Telegram Bot:**
  1. Buat bot lewat `@BotFather` (`/newbot`) → simpan `TELEGRAM_BOT_TOKEN`.
  2. Buka bot di Telegram lalu kirim `/start`.
  3. Buka `https://api.telegram.org/bot<TOKEN>/getUpdates` → salin angka `"chat":{"id":...}` sebagai `TELEGRAM_CHAT_ID`.

---

## 2. Setup Awal di VPS

```bash
git clone <URL_REPO_KAMU> wa-work-watcher
cd wa-work-watcher
npm ci
npm run build
npm test

cp .env.example .env
mkdir -p auth_info data knowledge
chmod 700 auth_info data knowledge
chmod 600 .env config.json
```

> Jika `npm ci` gagal saat compile `better-sqlite3`, install build tools dulu: `sudo apt update && sudo apt install -y build-essential python3`.

Isi file `.env` (`nano .env`):
```env
AI_BASE_URL=https://api.deepseek.com
AI_API_KEY=your_deepseek_api_key
AI_MODEL=deepseek-flash
ENABLE_VISION=true

TELEGRAM_BOT_TOKEN=your_bot_token
TELEGRAM_CHAT_ID=your_personal_chat_id

LOG_CHAT_IDS=false
LIST_GROUPS=false
SHOW_QR=false
```

---

## 3. Scan QR & Isi Whitelist

1. Set sementara `SHOW_QR=true` di `.env`, lalu jalankan:
   ```bash
   npm start
   ```
2. Scan QR dari HP (**WhatsApp → Perangkat Tertaut → Tautkan Perangkat**).
3. Untuk melihat semua daftar grup sekaligus (read-only), jalankan sekali:
   ```bash
   LIST_GROUPS=true npm start
   ```
   Atau aktifkan `LOG_CHAT_IDS=true` untuk mencetak ID saat ada pesan masuk.
4. Salin ID yang ingin dipantau ke `"whitelist"` di `config.json`. *(Jangan commit `config.json` yang sudah berisi ID asli ke Git.)*
5. Validasi format JSON:
   ```bash
   node -e "const c = JSON.parse(require('fs').readFileSync('config.json','utf8')); console.log('OK:', c.whitelist.length)"
   ```
6. Kembalikan `SHOW_QR=false`, `LOG_CHAT_IDS=false`, dan `LIST_GROUPS=false` di `.env`.

---

## 4. Jalankan 24/7 (`systemd`)

1. Kunci permission file rahasia & cek path `node`:
   ```bash
   chmod 700 auth_info data knowledge
   chmod 600 .env config.json auth_info/* data/* knowledge/* 2>/dev/null || true
   which node
   ```
   *(Sesuaikan `ExecStart=` di `deploy/wa-watcher.service` bila `which node` bukan `/usr/bin/node`.)*
2. Pasang & aktifkan service:
   ```bash
   sudo cp deploy/wa-watcher.service /etc/systemd/system/wa-watcher.service
   sudo systemctl daemon-reload
   sudo systemctl enable --now wa-watcher
   sudo systemctl status wa-watcher
   ```
3. Pantau log live:
   ```bash
   journalctl -u wa-watcher -f
   ```

Unit `systemd` sudah menyertakan `MemoryMax=300M`, `UMask=0077`, `NoNewPrivileges=true`, `PrivateTmp=true`, dan `NODE_OPTIONS=--dns-result-order=ipv4first`.

---

## 5. Tambah Docs Referensi Sistem (`knowledge/`, Opsional)

Taruh file dokumentasi Markdown (`.md`) sistem internal di folder `knowledge/` VPS (masuk `.gitignore`, tidak ikut Git). Upload lewat **`scp`**, jangan paste teks besar langsung ke `nano`:

```powershell
# Dari PowerShell lokal (pakai -P huruf besar jika VPS memakai port SSH custom)
scp -i "$HOME\.ssh\id_ed25519" -P <PORT_SSH> path\to\*.md <USER>@<IP_VPS>:/home/<USER>/wa-work-watcher/knowledge/
```

```bash
# Di VPS
chmod 600 ~/wa-work-watcher/knowledge/*.md
sudo systemctl restart wa-watcher
```

- File teknis/API (`*api-guide*`, `BEDSHERO_PMS.md`) hanya disertakan bila pesan memuat kata teknis (`api`, `endpoint`, `500`, `401`, `404`, `webhook`, `json`, dll.).
- Untuk menambah docs sistem baru di masa depan, cukup taruh `<nama-sistem>.md` di `knowledge/` lalu restart service — tanpa ubah kode.

---

## 6. Testing & Smoke Test

```bash
npm test                                    # Unit test (mock, tidak memanggil API asli)
npm run build                               # Kompilasi TypeScript ke dist/
npm run smoke                               # Uji panggilan asli ke API AI + docs knowledge/
npm run smoke -- "pertanyaan uji custom"    # Uji 1 pesan custom
```

---

## 7. Ganti Provider AI (DeepSeek → Gemini)

Ubah 3 baris di `.env`, lalu restart service (tanpa ubah kode):

```env
AI_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai/
AI_API_KEY=your_gemini_api_key
AI_MODEL=gemini-2.5-flash
```

```bash
sudo systemctl restart wa-watcher
npm run smoke
```

---

## 8. Update Kode di VPS (Whitelist Aman)

Jika `config.json` di repo ikut berubah, backup dulu agar `whitelist` dan `ignoredSuggestions` lokal tidak hilang:

```bash
cd ~/wa-work-watcher
cp config.json config.json.bak
git checkout -- config.json
git pull
node -e "const fs=require('fs'); const old=JSON.parse(fs.readFileSync('config.json.bak','utf8')); const cur=JSON.parse(fs.readFileSync('config.json','utf8')); cur.whitelist=old.whitelist; cur.ignoredSuggestions=old.ignoredSuggestions||[]; fs.writeFileSync('config.json', JSON.stringify(cur,null,2)+'\n', {mode:0o600}); console.log('OK:', cur.whitelist.length)"
chmod 600 config.json
npm run build
sudo systemctl restart wa-watcher
```

---

## Troubleshooting Ringkas

| Gejala | Penyebab & Solusi |
| :--- | :--- |
| `Permission denied (publickey)` saat `scp` | Cek port SSH (`scp -P <PORT>`) dan pastikan `~/.ssh/authorized_keys` bebas CRLF (`sed -i 's/\r$//' ~/.ssh/authorized_keys`). |
| `[TELEGRAM] Polling tombol error: fetch failed` berulang | IPv6 outbound VPS tidak aktif — pastikan `NODE_OPTIONS=--dns-result-order=ipv4first` aktif di `wa-watcher.service` (`sudo systemctl show wa-watcher -p Environment`). Blip tunggal ~90 detik sekali wajar karena NAT me-recycle koneksi keep-alive. |
| Tombol `PERLU REVIEW` tidak muncul lagi | Chat sudah pernah diklik **`❌ Abaikan`** (tersimpan permanen di `ignoredSuggestions` pada `config.json`), atau masih dalam cooldown 6 jam. |
| `Unterminated string in JSON` dari AI | Bot otomatis men-sanitize newline mentah dan retry 1×. Jalankan `npm run smoke` untuk memeriksa respons model. |
| Repo remote SHA-256 menolak push | Init repo lokal harus cocok: `git init --object-format=sha256 -b main`. |
| Sesi WA logout (`401`) / bentrok (`440`) | Bot mengirim alert ke Telegram dan berhenti reconnect agar tidak crash-loop. Untuk `401`, hapus isi `auth_info/` lalu login ulang dengan `SHOW_QR=true`. |

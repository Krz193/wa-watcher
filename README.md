# wa-work-watcher

[![CI](https://github.com/Krz193/wa-watcher/actions/workflows/ci.yml/badge.svg)](https://github.com/Krz193/wa-watcher/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A520-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![WhatsApp](https://img.shields.io/badge/Baileys-v7%20Read--Only-25D366?logo=whatsapp&logoColor=white)](https://github.com/WhiskeySockets/Baileys)
[![SQLite](https://img.shields.io/badge/SQLite-better--sqlite3-003B57?logo=sqlite&logoColor=white)](https://github.com/WiseLibs/better-sqlite3)
[![Security](https://img.shields.io/badge/Mode-Strict%20Read--Only-0F172A)](#keamanan--batasan-protokol)

Bot pemantau pesan WhatsApp pribadi yang berjalan **strictly read-only** di VPS Ubuntu headless. Bot menganalisis konteks percakapan (dan screenshot opsional) memakai AI OpenAI-compatible, lalu mengirim ringkasan, solusi, serta **draft balasan siap copy-paste** ke **Telegram Bot**.

[Fitur](#fitur-utama) · [Contoh Output](#contoh-output-telegram) · [Arsitektur](#struktur-proyek) · [Setup Cepat](#setup-cepat-di-vps) · [Konfigurasi](#referensi-konfigurasi) · [Maintenance](./docs/maintenance.md) · [Troubleshooting](#troubleshooting)

---

## Fitur Utama

- **Strictly Read-Only:** `sock` Baileys terisolasi di `src/wa-source.ts` (tidak pernah di-export). `markOnlineOnConnect: false`, serta `sendMessage`, `readMessages`, `sendPresenceUpdate`, dan `relayMessage` dikunci permanen (`writable: false, configurable: false`) agar melempar `READ_ONLY_MODE`.
- **Hemat Token (`fromMe`):** Balasanmu sendiri di chat whitelist tetap disimpan ke konteks, membatalkan klasifikasi tertunda, dan menghapus antrian digest basi untuk chat tersebut.
- **Vision Once (Simpan Teks Saja):** Screenshot JPEG/PNG/WebP `≤ 3 MB` diunduh sementara ke RAM, dikirim sekali ke AI vision, lalu `Buffer` langsung dibuang. SQLite hanya menyimpan deskripsi teks `image_note`.
- **Smart Knowledge Docs (`knowledge/`):** File `.md` internal hanya disisipkan **bagian (section) yang relevan** (maks. ~3.200 karakter ≈ ~800 token). Chat santai/di luar topik mengirim **0 token docs tambahan**.
- **Jadwal Hybrid WITA (`Asia/Makassar`):**
  - `URGENT` → langsung dikirim **24/7** (keyword kritis melewati debounce 45 detik, tetap lewat AI).
  - `KERJA` → pesan kerja `normal` pada jam aktif (**Senin–Jumat, `09:00–12:00` & `13:00–18:00` WITA**) dikirim setelah debounce 45 detik.
  - `DIGEST KERJA` → pesan `normal` di luar jam/hari kerja mengantre di SQLite dan dikirim gabungan saat jam aktif berikutnya.
- **Solusi & Draft Balasan Bernomor:** AI menghasilkan `suggested_action` dan `reply_draft` (otomatis daftar bernomor `1.`, `2.`, `3.` untuk jawaban bertahap) di dalam `<code>` Telegram (tap 1× di HP untuk copy).
- **Review Whitelist Interaktif:** Chat non-whitelist yang memicu `reviewKeywords` lokal memunculkan kartu **`PERLU REVIEW`** dengan tombol **`Tambah Whitelist`** / **`Abaikan`** (terkunci khusus `TELEGRAM_CHAT_ID` pemilik).

---

## Contoh Output Telegram

```text
📌 KERJA
Grup: Hospitality Bali System Only
Dari: Sales Hospitality Bali • 29 Des, 14.13 WITA • Perlu dibalas

Ringkasan
Klien menanyakan cara mengubah harga kamar harian di sistem.

Solusi
Arahkan ke Channel Manager > Rates & Availabilities > Update by Date.

Draft balasan (tap untuk copy)
Halo Kak, untuk ubah harga kamar harian di sistem:
1. Masuk ke menu Channel Manager -> Rates & Availabilities.
2. Klik Update by Date, pilih Date Range, Room Type, dan Rate Plan.
3. Isi harga baru lalu klik Apply Update.
```

---

## Keamanan & Batasan Protokol

- **Zero outbound WhatsApp action:** AI tidak memiliki *tool/function calling* dan tidak punya akses ke `sock`, sehingga kebal dari prompt injection.
- **Privasi data:** Chat di luar `whitelist` tidak disimpan ke SQLite, tidak mengunduh media, dan tidak dikirim ke AI. Pesan yang cocok dengan regex OTP/mutasi disaring lokal sebelum penyimpanan.
- **File permission:** `UMask=0077` di `systemd` memastikan sesi auth, SQLite (`.db`, `.db-wal`, `.db-shm`), dan file rahasia otomatis berizin ketat (`700` direktori, `600` file).
- **Catatan protokol WA:** Delivery ACK teknis multi-device tetap dikirim otomatis oleh server/protokol WhatsApp (bukan centang biru / *read receipt*).

---

## Struktur Proyek

| Path | Peran |
| :--- | :--- |
| `src/types.ts` | Tipe data bersama & kontrak `MessageSource` (swappable WA adapter) |
| `src/wa-source.ts` | Adapter Baileys (read-only guard, QR, `LIST_GROUPS`, download gambar `≤ 3 MB`) |
| `src/filter.ts` | Whitelist (`@lid` + nomor), regex OTP/sensitif, keyword urgent/review, jam kerja WITA |
| `src/store.ts` | SQLite (`better-sqlite3`, teks saja, antrian digest, auto-prune) |
| `src/knowledge.ts` | Loader & pemilih section `.md` lokal yang hemat token |
| `src/classifier.ts` | OpenAI-compatible `fetch()`, sanitizer JSON + retry 1×, fallback aman |
| `src/telegram.ts` | Notifikasi HTML, chunking ≤ 4.000 karakter, long-polling tombol whitelist |
| `src/index.ts` | Orkestrator (debounce, routing jam kerja, timer digest & prune) |
| `src/smoke-test.ts` | CLI `npm run smoke` untuk uji API AI asli tanpa menyentuh WA/Telegram |
| `deploy/wa-watcher.service` | Unit `systemd` (`MemoryMax=300M`, `UMask=0077`, `ipv4first`) |
| `test/*.test.ts` | Unit test (`node --import tsx --test`) |

---

## Prasyarat

- **Node.js ≥ 20** (disarankan **Node.js 22.18+ LTS**).
- **Git ≥ 2.42** jika meng-clone repo GitHub berformat **SHA-256**.
- **API Key AI:** DeepSeek (`deepseek-flash` untuk dukungan vision) atau Gemini.
- **Telegram Bot:**
  1. Buat bot lewat `@BotFather` (`/newbot`) → simpan `TELEGRAM_BOT_TOKEN`.
  2. Kirim `/start` sekali ke bot dari akun Telegram pribadi.
  3. Buka `https://api.telegram.org/bot<TOKEN>/getUpdates` → salin `"chat":{"id":...}` sebagai `TELEGRAM_CHAT_ID`.

---

## Setup Cepat di VPS

### 1. Clone, Install, & Build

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

> Jika `npm ci` gagal saat compile `better-sqlite3`, pasang build tools dulu: `sudo apt update && sudo apt install -y build-essential python3`.

### 2. Scan QR & Isi Whitelist

1. Isi `.env` (`nano .env`) dan set sementara `SHOW_QR=true`.
2. Jalankan `npm start`, lalu scan QR dari **WhatsApp → Perangkat Tertaut**.
3. Ambil daftar ID grup sekaligus (read-only):
   ```bash
   LIST_GROUPS=true npm start
   ```
   *(Untuk ID DM/grup baru yang aktif, gunakan `LOG_CHAT_IDS=true`.)*
4. Salin ID yang ingin dipantau ke `"whitelist"` di `config.json`, lalu validasi:
   ```bash
   node -e "const c = JSON.parse(require('fs').readFileSync('config.json','utf8')); console.log('OK:', c.whitelist.length)"
   ```
   *(Jangan commit `config.json` yang berisi ID asli ke Git.)*
5. Kembalikan `SHOW_QR=false`, `LOG_CHAT_IDS=false`, dan `LIST_GROUPS=false` di `.env`.

### 3. Aktifkan `systemd` (24/7)

```bash
chmod 700 auth_info data knowledge
chmod 600 .env config.json auth_info/* data/* knowledge/* 2>/dev/null || true
which node   # Sesuaikan ExecStart di deploy/wa-watcher.service bila bukan /usr/bin/node

sudo cp deploy/wa-watcher.service /etc/systemd/system/wa-watcher.service
sudo systemctl daemon-reload
sudo systemctl enable --now wa-watcher
sudo systemctl status wa-watcher
```

### 4. Upload Docs Referensi Sistem (`knowledge/`, Opsional)

Simpan dokumentasi `.md` internal di folder `knowledge/` VPS (masuk `.gitignore`). Upload lewat `scp`, bukan paste manual ke `nano`:

```powershell
scp -i "$HOME\.ssh\id_ed25519" -P <PORT_SSH> path\to\*.md <USER>@<IP_VPS>:/home/<USER>/wa-work-watcher/knowledge/
```

```bash
chmod 600 ~/wa-work-watcher/knowledge/*.md
sudo systemctl restart wa-watcher
```

- File teknis/API (`*api-guide*`, `BEDSHERO_PMS.md`) hanya disertakan jika pesan memuat kata teknis (`api`, `endpoint`, `500`, `401`, `404`, `webhook`, `json`, dll.).
- Untuk menambah sistem baru nanti, cukup taruh `<nama-sistem>.md` baru di `knowledge/` lalu restart service — tanpa ubah kode.

---

## Referensi Konfigurasi

### Environment Variables (`.env`)

| Variable | Wajib | Default | Fungsi |
| :--- | :---: | :--- | :--- |
| `AI_BASE_URL` | Ya | — | Base URL OpenAI-compatible (DeepSeek atau Gemini) |
| `AI_API_KEY` | Ya | — | API key provider AI |
| `AI_MODEL` | Ya | — | Nama model (mis. `deepseek-flash` atau `gemini-2.5-flash`) |
| `ENABLE_VISION` | Tidak | `true` | Aktifkan analisis gambar `≤ 3 MB` |
| `TELEGRAM_BOT_TOKEN` | Ya | — | Token bot dari `@BotFather` |
| `TELEGRAM_CHAT_ID` | Ya | — | Chat ID pribadi pemilik (otorisasi notifikasi & tombol) |
| `LOG_CHAT_IDS` | Tidak | `false` | Cetak ID chat masuk ke log SSH untuk discovery |
| `LIST_GROUPS` | Tidak | `false` | Cetak seluruh daftar grup + ID saat terhubung |
| `SHOW_QR` | Tidak | `false` | Tampilkan QR login di terminal SSH |
| `AUTH_DIR` | Tidak | `./auth_info` | Direktori sesi autentikasi Baileys |
| `DB_PATH` | Tidak | `./data/watcher.db` | Path file database SQLite |
| `CONFIG_PATH` | Tidak | `./config.json` | Path file konfigurasi aturan |
| `KNOWLEDGE_DIR` | Tidak | `./knowledge` | Direktori docs Markdown internal |

### File `config.json`

| Key | Fungsi |
| :--- | :--- |
| `timezone` | Zona waktu evaluasi jam kerja & tampilan waktu (default `Asia/Makassar`) |
| `whitelistFile` | Path file runtime state di luar Git (`./data/whitelist.json`) |
| `whitelist` | Fallback awal saja bila `whitelistFile` belum ada (auto-migrasi sekali) |
| `workHours` | Jadwal aktif (`ranges`: `09:00–12:00`, `13:00–18:00`, `days`: `[1..5]`) |
| `urgentRespectsWorkHours` | `false` agar `URGENT` dikirim 24/7 |
| `normalRealtimeInWorkHours` | `true` agar `normal` dikirim langsung setelah debounce saat jam aktif |
| `urgentKeywords` | Keyword kritis yang melewati debounce 45 detik (tetap lewat AI) |
| `reviewKeywords` | Keyword lokal untuk memicu kartu `PERLU REVIEW` pada chat non-whitelist |
| `ignoredSuggestions` | Fallback awal saja; runtime disimpan di `whitelistFile` |
| `sensitivePatterns` | Daftar regex lokal untuk menyaring OTP / kode verifikasi / mutasi |
| `workContext` | Konteks umum; profil peran pribadi bisa ditaruh di `knowledge/_role.md` (selalu masuk `systemPrompt`) |

---

## Operasional Harian

| Tugas | Perintah |
| :--- | :--- |
| Unit test (mock) | `npm test` |
| Build TypeScript | `npm run build` |
| Smoke test API AI asli | `npm run smoke` |
| Smoke test pesan custom | `npm run smoke -- "pertanyaan uji"` |
| Cek status & RAM | `sudo systemctl status wa-watcher` |
| Pantau log live | `journalctl -u wa-watcher -f` |
| Restart service | `sudo systemctl restart wa-watcher` |

### Ganti Provider AI (DeepSeek → Gemini)

Ubah 3 baris di `.env`, restart, lalu uji dengan `npm run smoke`:

```env
AI_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai/
AI_API_KEY=your_gemini_api_key
AI_MODEL=gemini-2.5-flash
```

### Update Kode di VPS (Whitelist Aman)

Jika `config.json` di repo berubah, backup dulu agar `whitelist` dan `ignoredSuggestions` lokal tidak hilang:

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

## Troubleshooting

| Gejala | Penyebab & Solusi |
| :--- | :--- |
| `Permission denied (publickey)` saat `scp` | Cek port SSH (`scp -P <PORT>`) dan bersihkan CRLF di `~/.ssh/authorized_keys` (`sed -i 's/\r$//' ~/.ssh/authorized_keys`). |
| `Polling tombol error: fetch failed` berulang | IPv6 outbound VPS tidak aktif — pastikan `NODE_OPTIONS=--dns-result-order=ipv4first` terpasang (`sudo systemctl show wa-watcher -p Environment`). Blip tunggal tiap ~90 detik wajar (recycle keep-alive NAT). |
| Kartu `PERLU REVIEW` tidak muncul lagi | Chat sudah pernah diklik `Abaikan` (ada di `ignoredSuggestions` pada `config.json`) atau masih dalam cooldown 6 jam. |
| `Unterminated string in JSON` dari AI | Bot otomatis men-sanitize newline mentah dan retry 1×. Uji langsung dengan `npm run smoke`. |
| Repo remote SHA-256 menolak push | Init repo lokal harus sama: `git init --object-format=sha256 -b main`. |
| Sesi WA logout (`401`) / bentrok (`440`) | Bot mengirim alert ke Telegram dan berhenti reconnect agar tidak crash-loop. Untuk `401`, hapus isi `auth_info/` lalu login ulang dengan `SHOW_QR=true`. |

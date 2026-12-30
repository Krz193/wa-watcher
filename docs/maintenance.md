# Panduan Maintenance `wa-work-watcher`

Panduan operasional harian di VPS Ubuntu beserta arti setiap perintah dan flag-nya. Ganti placeholder `<PORT_SSH>`, `<USER>`, `<IP_VPS>`, dan `<PATH_KEY>` sesuai server masing-masing (di laptop Windows biasanya `$HOME\.ssh\id_ed25519`).

> **Catatan keamanan:** Jangan pernah menaruh atau meng-commit API key, token bot, private key, isi chat klien, atau ID grup/nomor pribadi ke Git.

---

## 1. Cek Status, RAM, & Log Live

### Cek status service `systemd`
```bash
sudo systemctl status wa-watcher
```
- `sudo`: menjalankan perintah dengan hak admin (`root`).
- `systemctl`: alat pengelolaan service Linux (`systemd`).
- `status wa-watcher`: menampilkan apakah service `active (running)`, PID, pemakaian RAM (`Memory` vs batas `300.0M`), dan beberapa baris log terakhir. Tekan `q` untuk keluar.

### Pantau log secara langsung (*live*)
```bash
journalctl -u wa-watcher -f
```
- `journalctl`: membaca log dari sistem `systemd` (*journald*).
- `-u wa-watcher`: menyaring log hanya untuk unit (`u`) `wa-watcher.service`.
- `-f`: *follow* — terus menampilkan baris log baru secara real-time. Tekan `Ctrl+C` hanya menutup tampilan log; bot tetap jalan di background.

### Lihat N baris log terakhir tanpa *follow*
```bash
journalctl -u wa-watcher -n 30 --no-pager
```
- `-n 30`: hanya tampilkan 30 baris terakhir.
- `--no-pager`: cetak langsung ke terminal tanpa membuka viewer `less`.

### Cek variabel environment yang aktif di service
```bash
sudo systemctl show wa-watcher -p Environment
```
- `show`: menampilkan properti internal unit `systemd`.
- `-p Environment`: hanya mencetak properti (`p`) `Environment` (mis. memastikan `NODE_OPTIONS=--dns-result-order=ipv4first` aktif).

---

## 2. Restart, Stop, & Start Service

```bash
sudo systemctl restart wa-watcher   # Terapkan perubahan .env, config.json, knowledge/, atau hasil build
sudo systemctl stop wa-watcher      # Hentikan sementara (tidak mati permanen saat reboot)
sudo systemctl start wa-watcher     # Jalankan kembali setelah stop
```
- **Kapan wajib `restart`?** Setelah mengubah `.env`, `config.json`, file di `knowledge/` (termasuk `_role.md`), atau setelah `git pull && npm run build`.
- **Kapan TIDAK perlu `restart`?** Saat menambah/mengabaikan chat lewat tombol Telegram (`data/whitelist.json` langsung di-update di RAM dan disk).

### Jika file `deploy/wa-watcher.service` berubah
```bash
sudo cp deploy/wa-watcher.service /etc/systemd/system/wa-watcher.service
sudo systemctl daemon-reload
sudo systemctl restart wa-watcher
```
- `cp`: menyalin file unit baru ke direktori konfigurasi `systemd`.
- `daemon-reload`: meminta `systemd` membaca ulang definisi unit yang berubah sebelum `restart`.

---

## 3. Update Kode dari GitHub

```bash
cd ~/wa-work-watcher
git pull
npm ci
npm run build
sudo systemctl restart wa-watcher
```
- `cd ~/wa-work-watcher`: pindah ke folder proyek (`~` = folder home user).
- `git pull`: mengunduh commit terbaru dari remote dan menggabungkannya ke branch aktif.
- `npm ci`: (*clean install*) memasang dependency persis sesuai `package-lock.json`. Cukup jalankan bila `package.json` / `package-lock.json` ikut berubah.
- `npm run build`: mengompilasi TypeScript (`src/*.ts`) menjadi JavaScript (`dist/*.js`) yang dijalankan `systemd`.
- `sudo systemctl restart wa-watcher`: memuat ulang kode `dist/` terbaru.

*(Karena `whitelist` dan `ignoredSuggestions` sudah terpisah di `data/whitelist.json`, `git pull` aman selama `config.json` lokal tidak diubah.)*

---

## 4. Kelola `data/whitelist.json` & Permission

### Lihat isi whitelist & daftar abaikan
```bash
cd ~/wa-work-watcher
node -e "const d=JSON.parse(require('fs').readFileSync('data/whitelist.json','utf8')); console.log('whitelist:', d.whitelist.length, '\nignored:', d.ignoredSuggestions)"
```
- `node -e "..."`: menjalankan cuplikan JavaScript satu baris (`-e` = *eval*).
- `require('fs').readFileSync(..., 'utf8')`: membaca file JSON sebagai teks UTF-8.
- `JSON.parse(...)`: mengubah teks JSON menjadi objek agar bisa dihitung dan dicetak rapi.

### Reset daftar `ignoredSuggestions` (agar kartu `PERLU REVIEW` muncul lagi)
```bash
node -e "const fs=require('fs'); const p='data/whitelist.json'; const d=JSON.parse(fs.readFileSync(p,'utf8')); d.ignoredSuggestions=[]; fs.writeFileSync(p, JSON.stringify(d,null,2)+'\n', {mode:0o600}); console.log('OK')"
sudo systemctl restart wa-watcher
```
- `JSON.stringify(d, null, 2)`: merapikan format JSON dengan indentasi 2 spasi.
- `{ mode: 0o600 }`: menulis file dengan izin ketat hanya milik user (pemilik baca+tulis).
- `restart`: mereset cooldown 6 jam di RAM sekaligus memuat file terbaru.

### Kunci ulang permission file sensitif
```bash
chmod 700 auth_info data knowledge
chmod 600 .env config.json auth_info/* data/* knowledge/* 2>/dev/null || true
```
- `chmod`: mengubah izin akses file/folder Linux.
- `700` (direktori): pemilik bisa baca (`4`), tulis (`2`), dan masuk folder (`1`); grup/lainnya `0`.
- `600` (file): pemilik bisa baca (`4`) dan tulis (`2`); grup/lainnya `0`.
- `2>/dev/null || true`: menyembunyikan pesan error bila salah satu folder masih kosong agar perintah tetap sukses.

---

## 5. Upload Docs & `_role.md` ke `knowledge/`

Selalu gunakan **`scp`** dari laptop untuk file teks besar (jangan paste > 5 KB langsung ke `nano` / `cat` karena terminal SSH bisa memotong bagian tengah file).

```powershell
# Upload 1 file (_role.md)
scp -i "$HOME\.ssh\id_ed25519" -P <PORT_SSH> "path\lokal\_role.md" <USER>@<IP_VPS>:/home/<USER>/wa-work-watcher/knowledge/_role.md

# Upload semua file .md dari folder docs
scp -i "$HOME\.ssh\id_ed25519" -P <PORT_SSH> "path\lokal\*.md" <USER>@<IP_VPS>:/home/<USER>/wa-work-watcher/knowledge/
```
- `scp`: *secure copy* — menyalin file antar komputer lewat jalur SSH terenkripsi.
- `-i <path>`: menunjuk file SSH private key yang digunakan untuk autentikasi.
- `-P <PORT_SSH>`: menentukan port SSH tujuan (**huruf besar `-P`** pada `scp`, berbeda dari `ssh -p`).

Verifikasi integritas di VPS & terapkan:
```bash
chmod 600 ~/wa-work-watcher/knowledge/*.md
wc -c ~/wa-work-watcher/knowledge/*.md
grep -cE '^#{2,3} ' ~/wa-work-watcher/knowledge/*.md
sudo systemctl restart wa-watcher
```
- `wc -c`: menghitung jumlah byte tiap file (bandingkan dengan ukuran file lokal).
- `grep -cE '^#{2,3} '`: menghitung (`-c`) baris heading `##` / `###` memakai *extended regex* (`-E`) untuk memastikan file Markdown tidak terpotong.

---

## 6. Testing & Smoke Test API AI

```bash
npm test                                    # Unit test lokal dengan mock (0 biaya API)
npm run build                               # Validasi tipe TypeScript & hasilkan dist/
npm run smoke                               # Uji panggilan asli ke API AI + docs knowledge/
npm run smoke -- "pertanyaan uji custom"    # Uji 1 pesan custom
```
- `--` pada `npm run smoke -- "..."`: memisahkan argumen milik `npm` dari argumen teks yang diteruskan ke script `src/smoke-test.ts`.
- `npm run smoke` tidak menyentuh WhatsApp, SQLite, maupun Telegram. Exit code `1` bila respons AI jatuh ke fallback (`needs_manual_check: true`).

---

## 7. Analisis Keyword 3 Tanggal Aktif Terakhir (`watcher.db`)

Jalankan secara read-only di VPS untuk melihat kata terbanyak dari 3 tanggal aktif terakhir tiap grup whitelist (berguna untuk menyetel `urgentKeywords` dan `reviewKeywords`):

```bash
cd ~/wa-work-watcher && node -e "
const DB=require('better-sqlite3');
const db=new DB('./data/watcher.db',{readonly:true});
const rows=db.prepare(\`
  WITH dated AS (
    SELECT chat_id, text, date(timestamp/1000, 'unixepoch', '+8 hours') AS d
    FROM messages WHERE from_me = 0
  ),
  ranked AS (
    SELECT d.chat_id, d.d, d.text,
           DENSE_RANK() OVER (PARTITION BY d.chat_id ORDER BY d.d DESC) AS r
    FROM dated d
  )
  SELECT chat_id, d, text FROM ranked WHERE r <= 3
\`).all();
const freq=new Map();
for(const {text} of rows){
  for(const w of text.toLowerCase().match(/[a-z0-9]{3,}/g)||[]){
    freq.set(w,(freq.get(w)||0)+1);
  }
}
console.log('Total pesan:', rows.length);
console.log([...freq.entries()].sort((a,b)=>b[1]-a[1]).slice(0,50).map(([k,v])=>k+':'+v).join('\n'));
"
```
- `{ readonly: true }`: membuka SQLite hanya untuk baca — aman dijalankan saat bot aktif.
- `'+8 hours'`: konversi waktu UTC ke WITA (`Asia/Makassar`).
- `DENSE_RANK() OVER (PARTITION BY chat_id ORDER BY d DESC)`: memberi peringkat tanggal aktif terbaru per grup (mis. tgl 3, 7, 8 tetap terambil sebagai peringkat 1–3).

---

## 8. Ganti Provider AI (DeepSeek → Gemini)

Edit `.env` (`nano .env`), ubah 3 baris berikut:
```env
AI_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai/
AI_API_KEY=your_gemini_api_key
AI_MODEL=gemini-2.5-flash
```
Lalu restart dan verifikasi:
```bash
sudo systemctl restart wa-watcher && npm run smoke
```

---

## 9. Backup & Pemulihan Sesi WhatsApp

### Backup ringan (sesi auth + whitelist + knowledge)
```bash
cd ~/wa-work-watcher
tar -czf ~/wa-watcher-backup-$(date +%Y%m%d).tar.gz .env auth_info data/whitelist.json knowledge
chmod 600 ~/wa-watcher-backup-*.tar.gz
```
- `tar -czf <nama>`: *create* (`c`), kompres *gzip* (`z`), ke file (`f`) `<nama>`.
- `$(date +%Y%m%d)`: menyisipkan tanggal hari ini (mis. `20261230`).
- **Jangan** simpan backup berisi `.env` atau `auth_info/` di dalam repo Git atau cloud publik.

### Jika sesi WhatsApp logout (`401`)
```bash
sudo systemctl stop wa-watcher
rm -rf ~/wa-work-watcher/auth_info/*
SHOW_QR=true npm start
```
- `rm -rf`: menghapus file sesi lama secara paksa (`f`) dan rekursif (`r`). **Periksa path dengan teliti sebelum menekan Enter.**
- Scan QR ulang dari HP (**WhatsApp → Perangkat Tertaut**), hentikan dengan `Ctrl+C`, kunci permission (`chmod 600 auth_info/*`), lalu `sudo systemctl start wa-watcher`.

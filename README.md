# Zoom Notulensi

Ekstensi Chrome MV3 untuk merekam audio tab rapat Zoom, mentranskripsi audio secara lokal dengan `faster-whisper`, lalu menyusun notulensi Markdown memakai OpenCode CLI lokal (`opencode run`). Untuk rapat di aplikasi Zoom Desktop (Windows), tersedia aplikasi desktop terpisah di folder `desktop/` yang merekam audio via WASAPI loopback.

Alur kerja:

1. Side panel meminta service worker merekam tab Zoom aktif.
2. Service worker mengambil `streamId` via `chrome.tabCapture.getMediaStreamId` dan meneruskannya ke offscreen document.
3. Offscreen document merekam audio tab per chunk 10 detik dengan `MediaRecorder`, lalu mengirim tiap chunk ke `POST http://127.0.0.1:8000/transcribe`.
4. Transkrip live dikirim ke side panel dan disimpan di `chrome.storage.session`.
5. Tombol **Generate Notulensi** mengirim seluruh transkrip ke `POST http://127.0.0.1:8000/summarize`; hasil Markdown dapat diunduh sebagai file `.md`.

## Struktur Proyek

```text
zoom-notulensi/
├── backend/
│   ├── .env.example
│   ├── main.py
│   ├── requirements.txt
│   ├── summarizer.py
│   └── transcriber.py
├── extension/
│   ├── manifest.json
│   ├── offscreen.html
│   ├── package.json
│   ├── sidepanel.html
│   ├── src/
│   │   ├── background.ts
│   │   ├── offscreen.ts
│   │   ├── protocol.ts
│   │   └── sidepanel.ts
│   ├── tsconfig.json
│   └── vite.config.ts
├── desktop/
│   ├── app.py
│   ├── launcher.pyw
│   ├── recorder.py
│   ├── requirements.txt
│   ├── run.bat
│   └── zoom_transcript.ico
└── README.md
```

## Prasyarat

- Windows 10/11, macOS, atau Linux
- Python 3.10–3.12 (disarankan 3.11 atau 3.12 untuk kompatibilitas `faster-whisper`)
- Node.js 20 LTS atau lebih baru dan npm
- `ffmpeg` yang dapat dipanggil dari terminal
- OpenCode CLI terpasang, terkonfigurasi dengan model, dan perintah `opencode` tersedia di `PATH`
- Google Chrome 116 atau lebih baru

## 1. Siapkan Backend

### 1.1 Buat virtual environment

Windows PowerShell:

```powershell
cd C:\zoom-notulensi\backend
python -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install --upgrade pip
pip install -r requirements.txt
Copy-Item .env.example .env
```

Jika PowerShell menolak aktivasi skrip, jalankan sekali:

```powershell
Set-ExecutionPolicy -Scope CurrentUser RemoteSigned
```

Alternatif tanpa mengubah execution policy:

```powershell
.\.venv\Scripts\python.exe -m pip install --upgrade pip
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
```

Windows Command Prompt:

```bat
cd C:\zoom-notulensi\backend
python -m venv .venv
.venv\Scripts\activate.bat
python -m pip install --upgrade pip
pip install -r requirements.txt
copy .env.example .env
```

macOS/Linux:

```bash
cd zoom-notulensi/backend
python3 -m venv .venv
source .venv/bin/activate
python -m pip install --upgrade pip
pip install -r requirements.txt
cp .env.example .env
```

Model Whisper (`small` secara default) akan diunduh otomatis oleh `faster-whisper` saat transkripsi pertama.

### 1.2 Instal ffmpeg

Windows dengan winget:

```powershell
winget install --id Gyan.FFmpeg -e
```

Windows dengan Chocolatey:

```powershell
choco install ffmpeg -y
```

macOS:

```bash
brew install ffmpeg
```

Ubuntu/Debian:

```bash
sudo apt update
sudo apt install -y ffmpeg
```

Tutup lalu buka kembali terminal, kemudian verifikasi:

```bash
ffmpeg -version
```

Jika `ffmpeg` tidak masuk `PATH`, isi path executable di `backend/.env`:

```dotenv
FFMPEG_BINARY=C:/ffmpeg/bin/ffmpeg.exe
```

### 1.3 Siapkan OpenCode CLI

Instal OpenCode CLI secara global:

```bash
npm install -g @opencode/cli
```

Verifikasi perintah tersedia di `PATH`:

```bash
opencode --version
```

Konfigurasikan provider/model OpenCode sesuai akun atau model lokal yang dipakai (misalnya lewat `opencode auth login` atau konfigurasi OpenCode), lalu uji:

```bash
opencode run "Balas persis satu kata: OK"
```

Konfigurasi default di `backend/.env`:

```dotenv
OPENCODE_BIN=opencode
OPENCODE_TIMEOUT_SECONDS=300
```

Jika executable OpenCode tidak berada di `PATH`, isi path lengkapnya:

```dotenv
OPENCODE_BIN=C:/Users/nama/AppData/Roaming/npm/opencode.cmd
```

Backend menjalankan `opencode run` dengan prompt dan transkrip dikirim lewat stdin, sehingga transkrip panjang tidak terpotong batas argumen command line.

### 1.4 Jalankan backend

Dengan venv aktif:

```bash
cd zoom-notulensi/backend
python main.py
```

Atau langsung memakai Uvicorn:

```bash
uvicorn main:app --host 127.0.0.1 --port 8000
```

Cek kesehatan backend:

```bash
curl http://127.0.0.1:8000/health
```

Contoh respons:

```json
{"status":"ok","whisper_model":"small","opencode_available":true,"opencode_bin":"opencode"}
```

Jika perintah `opencode` tidak ditemukan di `PATH`, respons menjadi:

```json
{"status":"degraded","whisper_model":"small","opencode_available":false,"opencode_bin":"opencode"}
```

Dokumentasi interaktif tersedia di <http://127.0.0.1:8000/docs>.

## 2. Build Ekstensi

```bash
cd zoom-notulensi/extension
npm install
npm run build
```

Hasil build berada di `extension/dist/` dan berisi:

```text
dist/
├── assets/
├── background.js
├── manifest.json
├── offscreen.html
└── sidepanel.html
```

Mode pengembangan (rebuild otomatis saat file berubah):

```bash
npm run dev
```

Type-check saja:

```bash
npm run typecheck
```

## 3. Load Unpacked di Chrome

1. Buka `chrome://extensions`.
2. Aktifkan **Developer mode** di kanan atas.
3. Klik **Load unpacked**.
4. Pilih folder `C:\zoom-notulensi\extension\dist` (folder `dist`, bukan folder `extension`).
5. Sematkan ikon **Zoom Notulensi** ke toolbar jika belum terlihat.

Jika `manifest.json` atau kode diubah, jalankan `npm run build` lalu klik ikon **Reload** pada kartu ekstensi.

## 4. Cara Menggunakan

1. Pastikan backend berjalan di `http://127.0.0.1:8000` dan OpenCode CLI tersedia (`opencode --version`).
2. Buka rapat Zoom di Chrome pada tab `https://*.zoom.us/...`.
3. Klik ikon ekstensi **Zoom Notulensi** untuk membuka side panel.
4. Pastikan indikator backend berstatus **Online** dan OpenCode siap.
5. Pilih bahasa transkripsi: **Bahasa Indonesia** (`id`) atau **English** (`en`).
6. Klik **Start**. Izinkan ekstensi memakai audio tab jika diminta.
7. Audio tab tetap terdengar dan transkrip muncul setiap ±10 detik.
8. Klik **Stop** untuk menghentikan rekaman dan menunggu sisa chunk selesai ditranskripsi.
9. Klik **Generate Notulensi** untuk membuat ringkasan Markdown via OpenCode CLI.
10. Klik **Download .md** untuk menyimpan notulensi.

Catatan:

- Ekstensi ini hanya merekam audio **tab browser Chrome**. Untuk rapat di aplikasi Zoom Desktop, gunakan aplikasi di folder `desktop/` (lihat bagian 5).
- Saat merekam, audio tab dialihkan melalui offscreen document agar tetap terdengar.
- Jangan menutup atau menavigasi tab Zoom selama perekaman; track audio akan berhenti dan side panel menampilkan error.

## 5. Aplikasi Desktop untuk Zoom Desktop App (Windows)

Zoom Desktop App tidak bisa memuat ekstensi Chrome. Untuk merekam rapat di aplikasi Zoom Desktop, gunakan aplikasi desktop Tkinter di folder `desktop/`. Aplikasi ini menangkap audio yang diputar ke speaker/headphone lewat **WASAPI loopback** (`soundcard`), opsional digabung dengan mikrofon Anda, lalu mengirim chunk WAV ke backend yang sama.

Prasyarat tambahan:

- Windows 10/11
- Mikrofon/speaker aktif (tidak dipakai mode eksklusif)
- Dependensi desktop terpasang di virtual environment backend:

```powershell
cd C:\zoom-notulensi\backend
.\.venv\Scripts\python.exe -m pip install -r ..\desktop\requirements.txt
```

Jalankan backend di terminal terpisah, lalu jalankan aplikasi desktop:

```powershell
cd C:\zoom-notulensi\desktop
.\run.bat
```

Atau langsung:

```powershell
cd C:\zoom-notulensi\desktop
..\backend\.venv\Scripts\python.exe app.py
```

Shortcut desktop **`zoom_transcript`** (ikon mikrofon) otomatis menjalankan `desktop/launcher.pyw`: mengecek backend di `127.0.0.1:8000`, menyalakan backend tanpa jendela konsol jika belum berjalan, lalu membuka aplikasi dengan judul **Zoom Transcript - Notulensi Rapat**. Jika shortcut terhapus, buat ulang dengan target `backend\.venv\Scripts\pythonw.exe`, argumen `"C:\zoom-notulensi\desktop\launcher.pyw"`, working directory `desktop`, dan ikon `desktop\zoom_transcript.ico`.

Cara pakai:

1. Pastikan backend berjalan di `http://127.0.0.1:8000`; indikator kanan atas harus **Backend online · OpenCode siap**.
2. Pilih **Audio Zoom Desktop** (output yang dipakai Zoom, biasanya default) dan **Mikrofon** (default: mikrofon bawaan) agar suara Anda ikut tercatat. Pilih **Tidak digabung** jika hanya ingin suara peserta lain.
3. Pilih bahasa transkripsi dan panjang chunk (default 25 detik; 20–30 detik disarankan agar Whisper tidak membuang waktu pada padding 30 detik).
4. Saat rapat Zoom Desktop dimulai, klik **● Mulai Rekam**.
5. Saat merekam, tab **Transkrip** menampilkan transkrip live cepat memakai model `tiny` (default; bisa diubah lewat env `LIVE_WHISPER_MODEL`). Setiap chunk WAV 16 kHz disimpan sementara di folder temp.
6. Klik **■ Stop**. Rekaman langsung berhenti; aplikasi lalu menyusun **transkrip final** dari seluruh audio memakai model `base` (default; env `FINAL_WHISPER_MODEL`) dan mengganti transkrip live di tab **Transkrip**.
7. Tunggu sampai status **“Transkrip final selesai. Siap dibuat notulensi.”**
8. Klik **Generate Notulensi**, lalu **Download .md** untuk menyimpan hasil dari tab **Notulensi Markdown**.

Catatan:

- Mode hybrid: `tiny` untuk tampilan live yang responsif, `base` untuk akurasi transkrip final. Audio final tetap diproses Whisper pada 16 kHz mono.
- File audio sementara 16 kHz mono ≈ 1,9 MB/menit atau ±115 MB/jam; otomatis dihapus setelah transkrip final selesai atau saat aplikasi ditutup. Jika driver loopback macet saat Stop, transkrip final tetap dimulai setelah 4 detik dari chunk yang sudah tersimpan.
- Aplikasi merekam audio yang benar-benar diputar ke speaker/headphone. Jika Zoom memakai headset Bluetooth/USB, pilih perangkat output tersebut di daftar.
- Jangan memilih perangkat output yang sama untuk speaker dan mikrofon bila menimbulkan gema.
- Variabel `BACKEND_URL`, `LIVE_WHISPER_MODEL`, dan `FINAL_WHISPER_MODEL` dapat diisi di environment.

## API Backend

| Metode | Endpoint | Body | Respons |
| --- | --- | --- | --- |
| `GET` | `/health` | - | `{"status":"ok","whisper_model":"...","opencode_available":true,"opencode_bin":"opencode"}` |
| `POST` | `/transcribe` | `multipart/form-data`: `file` (audio), `language` opsional `id`/`en`, `model` opsional (`tiny`/`base`/`small`/...) | `{"text":"...","segments":[{"start":0,"end":1.2,"timestamp":"00:00:00.000 --> 00:00:01.200","text":"..."}],"model":"base","language":"id","language_probability":0.99,"duration":10.0}` |
| `POST` | `/summarize` | JSON: `{"transcript":"..."}` atau `{"text":"..."}` | `{"markdown":"# Notulensi Rapat ...","engine":"opencode"}` |

Contoh uji manual:

```bash
curl -F "file=@contoh.webm" -F "language=id" http://127.0.0.1:8000/transcribe
```

```bash
curl -X POST http://127.0.0.1:8000/summarize ^
  -H "Content-Type: application/json" ^
  -d "{\"transcript\":\"Rapat membahas target penjualan. Budi menyelesaikan laporan Jumat.\"}"
```

Untuk shell bash, gunakan `\` sebagai pengganti `^`.

## Troubleshooting

- **Indikator backend offline**: pastikan proses backend berjalan di `127.0.0.1:8000` dan tidak diblokir firewall. Uji `http://127.0.0.1:8000/health` di browser.
- **`ffmpeg tidak ditemukan`**: pasang ffmpeg atau isi `FFMPEG_BINARY` di `backend/.env` dengan path lengkap.
- **Start menolak tab**: buka rapat di tab dengan URL `https://*.zoom.us/...` lalu buka side panel lagi.
- **`Only a single offscreen document`**: tutup semua side panel/reload ekstensi, lalu coba Start kembali.
- **OpenCode tidak ditemukan / gagal membuat notulensi**: pastikan `opencode --version` berhasil di terminal yang sama, model OpenCode sudah terkonfigurasi, dan `OPENCODE_BIN` menunjuk executable yang benar. Uji manual dengan `opencode run "Balas OK"`.
- **`opencode run` timeout**: naikkan `OPENCODE_TIMEOUT_SECONDS` di `backend/.env`, lalu restart backend. Log detail error CLI juga tampil di terminal backend.
- **Transkrip chunk gagal**: lihat pesan peringatan kuning di side panel dan log terminal backend. Chunk yang gagal tidak menghentikan chunk berikutnya.
- **Perubahan kode tidak muncul**: jalankan `npm run build`, lalu **Reload** ekstensi di `chrome://extensions` dan tutup-buka side panel.

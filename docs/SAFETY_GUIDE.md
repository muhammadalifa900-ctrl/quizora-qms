# Panduan Safety Check-in & Berbagi Lokasi — RecliumQuiz + WhatsApp

Panduan praktis untuk panitia dan peserta kegiatan outing class (study tour, field trip, atau kegiatan komunitas lain). Dokumen ini menjelaskan fitur **Safety Check-in** di RecliumQuiz, panduan **Live Location WhatsApp** sebagai cadangan utama, serta aturan privasi yang wajib dipatuhi panitia.

> **Prinsip utama:** lokasi peserta **hanya** dikumpulkan jika peserta **memberikan persetujuan eksplisit**. Fitur ini mati secara default. Tidak ada pelacakan diam-diam, tidak ada riwayat lokasi, dan peserta dapat berhenti kapan saja.

---

## 1. Ringkasan singkat

| Kebutuhan | Solusi |
| --- | --- |
| Memberi kabar aman / butuh bantuan tanpa membagikan lokasi | **Safety Check-in** di RecliumQuiz (tanpa koordinat) |
| Panitia ingin tahu posisi peserta yang bersedia | **Berbagi Lokasi** di RecliumQuiz (opsional, berbasis waktu) |
| Peserta tertinggal / terpisah dari rombongan | Cek tab **Safety Peserta** di dashboard admin + hubungi peserta |
| HP hilang atau layar terkunci | **Live Location WhatsApp** di grup panitia + Find My Device / Find My |
| Peserta menolak berbagi lokasi | Tidak masalah — gunakan check-in manual dan *roll call* biasa |

Fitur RecliumQuiz hanya berjalan selama halaman RecliumQuiz **terbuka dan layar tidak terkunci**. Karena itu, untuk perlindungan selama perjalanan, gunakan **kombinasi RecliumQuiz + Live Location WhatsApp**.

---

## 2. Fitur Safety di RecliumQuiz

### 2.1 Untuk peserta (`#/safety` → menu **Safety Check-in**)

1. Masuk ke dashboard peserta, lalu pilih **Safety Check-in** di sidebar.
2. Halaman terbagi menjadi dua kartu:
   - **Berbagi Lokasi (opsional)** — default mati.
   - **Check-in & Minta Bantuan** — selalu tersedia, bahkan tanpa izin lokasi.
3. **Untuk membagikan lokasi:**
   1. Isi **Bus / Kelompok** (opsional, mis. `Bus 2` atau `Kelompok 5`).
   2. Pilih **Durasi Berbagi**: 30 menit, 1 jam, 2 jam, 4 jam, atau 8 jam. Berbagi berhenti otomatis saat durasi habis.
   3. Centang pernyataan persetujuan: *"Saya setuju lokasi saya dibagikan kepada panitia safety RecliumQuiz selama durasi yang saya pilih..."*
   4. Tekan **Bagikan Lokasi Saya**. Browser akan meminta izin lokasi (muncul sekali). Pilih **Izinkan**.
   5. Selama berbagi aktif, lokasi diperbarui otomatis sekitar **tiap 30 detik** selama halaman terbuka dan sedang dilihat. Kartu menampilkan sisa waktu, bus/kelompok, waktu pembaruan terakhir, dan akurasi.
   6. Tekan **Hentikan Berbagi Lokasi** kapan saja. Koordinat langsung dihapus dari server.
4. **Check-in tanpa lokasi:**
   - Tekan **Saya Aman** atau **Butuh Bantuan** (opsional isi catatan singkat, maks. 300 karakter).
   - Status check-in tidak mengirim lokasi baru. Panitia hanya melihat lokasi jika Anda sedang berbagi lokasi di kartu Berbagi Lokasi.
   - Untuk **Butuh Bantuan**, segera hubungi panitia secara langsung juga (telepon/WA). Jika darurat, hubungi **112**.
5. **Jika izin lokasi ditolak atau tidak tersedia:**
   - Pesan akan menjelaskan cara mengaktifkan izin lokasi di browser (setelan situs → Lokasi → Izinkan), lalu muat ulang halaman.
   - Check-in manual tetap bisa digunakan. Tidak ada paksaan berbagi lokasi.

> **Penting:** Jangan menutup browser, mengunci layar, atau berpindah ke aplikasi lain terlalu lama saat bergantung pada berbagi lokasi RecliumQuiz. Browser (terutama iOS/Safari) dapat menangguhkan pembaruan lokasi ketika halaman tidak aktif. Untuk kondisi itu, gunakan Live Location WhatsApp.

### 2.2 Untuk panitia (`#/safety` → menu **Safety Peserta** di dashboard admin)

Halaman admin menampilkan:

- **Ringkasan:** jumlah peserta terdaftar, yang sedang membagikan lokasi, lokasi *stale* (> 5 menit tanpa pembaruan), peserta **Butuh Bantuan**, dan peserta **Check-in Aman**.
- **Banner peringatan:**
  - Merah jika ada peserta berstatus **Butuh bantuan** — segera hubungi peserta dan cek lokasi terakhir bila tersedia.
  - Kuning jika ada peserta yang membagikan lokasi tetapi belum memperbarui > 5 menit (*stale*).
- **Tabel peserta:** nama/email, bus/kelompok, status check-in + catatan, status berbagi (Membagikan / Dihentikan / Kedaluwarsa / Tidak membagikan), serta **Lokasi Terakhir**:
  - Koordinat terbaru (6 desimal), akurasi (meter), dan waktu pembaruan relatif.
  - Label **Stale > 5 mnt** bila pembaruan sudah lewat 5 menit.
  - Tombol **Buka Peta** membuka titik koordinat di **Google Maps** pada tab baru (`google.com/maps?q=lat,lng`).
  - Untuk peserta yang berhenti/kedaluwarsa, kolom lokasi menampilkan **"Koordinat sudah dihapus"**. Tidak ada riwayat lokasi.
- **Filter** (Semua, Butuh Bantuan, Membagikan, Lokasi Stale, Belum Check-in) dan **pencarian** nama/email/kelompok.
- Tabel dan ringkasan **diperbarui otomatis tiap 20 detik** dan saat tab admin aktif kembali. Tombol **Muat Ulang** tersedia untuk pembaruan manual.

**Alur respons panitia:**

1. **Butuh bantuan** → hubungi peserta via telepon/WA dalam < 1 menit. Jika lokasi aktif, buka peta; kirim tim terdekat. Jika tidak ada jawaban dan situasi berisiko, eskalasi ke koordinator lapangan/polisi setempat.
2. **Lokasi stale > 5 menit** → peserta mungkin mengunci layar, menutup browser, kehilangan sinyal, atau HP mati. Hubungi peserta; minta memperbarui halaman RecliumQuiz atau aktifkan Live Location WhatsApp.
3. **Belum check-in** → ingatkan peserta untuk check-in **Saya Aman** saat *roll call* berkala (mis. setiap turun bus/istirahat).
4. **Tidak membagikan** → bukan pelanggaran. Gunakan *roll call* dan WA manual.

---

## 3. Data apa yang disimpan dan berapa lama?

| Data | Kapan disimpan | Kapan dihapus |
| --- | --- | --- |
| Persetujuan (`consent_accepted`, versi `safety-2026-12-19`, waktu persetujuan) | Saat mulai berbagi | Saat baris dihapus otomatis |
| Bus/kelompok | Saat mulai berbagi atau check-in | Saat baris dihapus otomatis |
| Koordinat terbaru + akurasi | Hanya selama berbagi aktif, satu titik terbaru (tanpa riwayat) | **Langsung saat berhenti, kedaluwarsa, atau dibersihkan** |
| Status check-in (`safe` / `need_help`), catatan, waktu | Saat check-in (tanpa lokasi) | Saat baris dihapus otomatis |

- **Retensi:** baris safety dihapus otomatis **24 jam setelah aktivitas terakhir** (pembaruan lokasi atau check-in/stop) oleh pembersihan di server. Tidak ada data safety yang dipakai untuk penilaian atau hukuman.
- **Akses:** pembacaan dan penulisan hanya melalui API server (service role). Browser peserta tidak dapat membaca tabel `safety_shares` secara langsung (RLS aktif, tanpa hak akses `anon`/`authenticated`). Hanya akun admin yang dapat memanggil `GET /api/safety/overview`.
- **Yang tidak dilakukan RecliumQuiz:** tidak ada pelacakan latar belakang, tidak ada riwayat perjalanan, tidak ada embed peta pihak ketiga (peta dibuka lewat tautan Google Maps di tab baru), tidak ada berbagi data ke pihak ketiga oleh RecliumQuiz, dan tidak ada lokasi yang dikirim oleh tombol check-in.

---

## 4. Panduan Live Location WhatsApp (cadangan utama)

Live Location WhatsApp sangat berguna karena pembaruan lokasi dilakukan oleh aplikasi WhatsApp, sehingga biasanya tetap berjalan saat layar dikunci atau browser ditutup (kebijakan daya tahan aplikasi berbeda tiap perangkat; tetap minta peserta tidak mematikan paksa WhatsApp).

### 4.1 Membagikan live location (peserta)

1. Buka **grup panitia/kelas** atau chat panitia di WhatsApp.
2. Ketuk ikon **lampiran** (klip kertas/plus) → **Location** → **Share live location**.
3. Pilih durasi yang tersedia (mis. 15 menit, 1 jam, atau 8 jam — pilih sesuai durasi kegiatan; sesuaikan agar tidak melebihi kebutuhan).
4. Ketuk **Send/Kirim**. Pesan live location tampil di chat dan terus diperbarui.
5. **Menghentikan:** ketuk pesan live location di chat → **Stop sharing / Berhenti membagikan**. Live location juga berhenti otomatis saat durasi habis.
6. Jika hanya ingin dibagikan ke panitia tertentu, kirim di chat pribadi dengan panitia tersebut. Untuk grup, semua anggota grup dapat melihatnya — pastikan grup hanya berisi peserta dan panitia kegiatan.

### 4.2 Melihat live location (panitia)

1. Buka grup/chat tempat peserta mengirim live location, lalu ketuk pesan live location → peta akan menampilkan posisi terbaru peserta.
2. Untuk melihat beberapa peserta sekaligus, buka setiap pesan live location; koordinat dapat dibuka di Google Maps melalui opsi bagikan/buka di peta.
3. Minta peserta mengirim live location di **grup panitia khusus** (mis. "Panitia Outing — Live Location") atau ke nomor panitia penyelamat (*safety officer*) yang ditugaskan.
4. Jadwalkan **roll call** berkala di grup: peserta yang belum check-in di RecliumQuiz diminta membalas "Aman — [bus]".

### 4.3 Jika HP hilang atau tertinggal

1. Peserta segera memberi tahu panitia (via HP teman atau tatap muka) dan meminta bantuan menghubungi nomor HP tersebut.
2. **Android:** buka [google.com/android/find](https://www.google.com/android/find) dari perangkat lain → masuk akun Google yang sama → lihat lokasi terakhir, mainkan suara, kunci, atau hapus data.
3. **iPhone:** buka aplikasi **Find My** atau [icloud.com/find](https://www.icloud.com/find) dari perangkat lain → masuk Apple ID yang sama → lihat lokasi, tandai sebagai hilang, atau hapus.
4. Hubungi panitia/keamanan lokasi setempat, operator seluler untuk blokir SIM, dan **polisi (110)** bila dicurigai hilang/dicuri. Untuk darurat umum hubungi **112**.
5. Ingat: aplikasi web RecliumQuiz **tidak dapat** melacak HP yang hilang, mati, atau tanpa koneksi. Data lokasi terakhir di panel admin hanya berasal dari sesi berbagi yang masih aktif sebelum HP hilang.

---

## 5. SOP singkat panitia saat outing

**Sebelum berangkat**

- Bentuk kelompok/bus dan catat daftar anggota + nomor kontak darurat (minimal 2 nomor per peserta: peserta dan wali/keluarga).
- Tunjuk 1–2 **safety officer** yang memegang tab **Safety Peserta** di dashboard admin.
- Sampaikan ke peserta: fitur berbagi lokasi **opsional dan dengan persetujuan**; check-in manual tetap wajib saat *roll call*.
- Minta peserta yang bersedia mengaktifkan **Live Location WhatsApp** untuk durasi kegiatan (bagikan di grup panitia). Ingatkan cara menghentikannya.
- Pastikan situs RecliumQuiz diakses lewat **HTTPS** (mis. `https://quizora-qms.netlify.app`) agar izin lokasi browser tersedia.

**Selama kegiatan**

- Lakukan *roll call* di setiap titik turun/naik bus dan waktu istirahat; minta peserta check-in **Saya Aman** di RecliumQuiz.
- Pantau tab **Safety Peserta** (auto-refresh 20 detik) dan grup WhatsApp.
- Respons **Butuh Bantuan** < 1 menit; respons **stale > 5 menit** dengan telepon/WA.
- Jangan pernah membagikan tangkapan layar lokasi/status peserta ke grup umum atau media sosial.

**Setelah kegiatan**

- Ingatkan peserta untuk menekan **Hentikan Berbagi Lokasi** di RecliumQuiz dan menghentikan Live Location WhatsApp.
- Pastikan tidak ada peserta berstatus **Butuh Bantuan** yang belum ditangani.
- Data safety RecliumQuiz terhapus otomatis maksimal 24 jam setelah aktivitas terakhir; tidak perlu menghapus manual.
- Evaluasi singkat: apakah ada peserta yang kesulitan izin lokasi, sinyal, atau pemahaman check-in.

---

## 6. Privasi, etika, dan kepatuhan

- **Dasar pemrosesan:** persetujuan eksplisit peserta (opt-in). Jangan memaksa, memberi sanksi, atau mengancam peserta yang menolak berbagi lokasi. Check-in manual dan *roll call* tetap berlaku sama.
- **Tujuan terbatas:** hanya untuk keselamatan (menemukan peserta tertinggal dan membantu pencarian HP). Dilarang memakai data lokasi untuk penilaian, disiplin, pengawasan pribadi, atau tujuan lain.
- **Minimisasi data:** hanya satu titik lokasi terbaru selama berbagi aktif; tanpa riwayat; tanpa akses latar belakang; tanpa embed peta pihak ketiga.
- **Pembatasan akses:** hanya panitia yang ditugaskan (akun admin) yang boleh mengakses halaman Safety Peserta. Jangan berbagi akun admin. Ganti kata sandi admin awal.
- **Kepatuhan:** kegiatan di Indonesia tunduk pada **UU No. 27 Tahun 2022 tentang Pelindungan Data Pribadi (UU PDP)**. Lokasi adalah data pribadi; pastikan panitia memiliki dasar persetujuan, membatasi akses, dan menghapus data setelah kegiatan. Untuk kegiatan sekolah, libatkan pihak sekolah/wali murid sesuai kebijakan internal.
- **Insiden:** jika ada kebocoran akses atau penyalahgunaan data, hentikan penggunaan, ganti kredensial admin, dan laporkan ke penanggung jawab kegiatan.

---

## 7. Batasan teknis yang perlu diketahui

- **Hanya saat halaman terbuka:** pembaruan lokasi RecliumQuiz berjalan saat tab terlihat dan layar tidak terkunci. Menutup browser/tab, mengunci layar, atau berpindah aplikasi dapat menghentikan pembaruan (terutama di iOS). Ini alasan **Live Location WhatsApp** menjadi cadangan utama.
- **Lokasi bisa tidak akurat:** akurasi bergantung pada GPS, Wi-Fi, dan sinyal seluler; di dalam gedung atau area terpencil bisa meleset puluhan–ratusan meter. Nilai akurasi ditampilkan di panel admin.
- **HP hilang/mati:** tidak dapat dilacak oleh aplikasi web. Gunakan Find My Device / Find My dan prosedur kehilangan di atas.
- **Izin browser:** izin lokasi hanya diminta setelah peserta menekan tombol berbagi (bukan saat halaman dimuat). Jika ditolak, peserta dapat mengaktifkannya lewat setelan situs lalu mencoba lagi.
- **Bukan pengganti layanan darurat:** untuk keadaan darurat, selalu hubungi panitia dan layanan darurat setempat (112/110/119).

---

## 8. Referensi teknis singkat

- Endpoint peserta (perlu login):
  - `GET /api/safety/me` — status berbagi & check-in milik sendiri (tanpa koordinat).
  - `POST /api/safety/share/start` — `{ consent: true, duration_minutes, group_label, latitude, longitude, accuracy }`; tanpa `consent: true` → `422 CONSENT_REQUIRED`.
  - `POST /api/safety/share/location` — hanya saat berbagi aktif; selain itu `409 SHARE_NOT_ACTIVE`.
  - `POST /api/safety/share/stop` — menghentikan berbagi & menghapus koordinat.
  - `POST /api/safety/checkin` — `{ status: "safe" | "need_help", note, group_label }`; tanpa koordinat.
- Endpoint admin: `GET /api/safety/overview` — ringkasan + daftar peserta; koordinat hanya disertakan untuk berbagi yang aktif.
- Header `Permissions-Policy: geolocation=(self)` dan CSP ketat (`script-src 'self'`, tanpa `unsafe-inline`) berlaku di Netlify maupun server lokal.
- Migrasi database: `supabase/migrations/20261219000005_safety.sql`.

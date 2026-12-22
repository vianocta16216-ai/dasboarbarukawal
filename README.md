# Kawal SPIP Kabupaten Mahakam Ulu

Pembaruan 22 Desember 2026 · Tampilan 20261222.1

Paket ini memuat kode aplikasi Cloudflare Pages, Functions, Worker realtime, Worker cadangan Google Drive, serta perangkat uji lokal. ZIP awal tetap menjadi acuan untuk pemulihan. Paket tidak berisi salinan data produksi.

## Menggunakan tampilan baru

- Pada **Daftar OPD**, ketik sebagian nama perangkat daerah. Hapus teks pencarian untuk menampilkan kembali semua baris. Pencarian hanya menyaring tampilan tabel. Perhitungan indikator dan data yang disimpan tetap mencakup seluruh OPD sesuai hak akses.
- Pilih **Nilai & Status**, **Struktur & QA**, **Kertas Kerja**, **Risiko**, atau **RTP & LHE** untuk bergeser ke kolom tujuan. Nomor, nama OPD, dan judul kolom tetap terlihat ketika tabel digulir. Semua 30 kolom dipertahankan.
- Pada **Dashboard**, 10 kartu indikator ditata ulang sesuai lebar layar. Mode hasil resmi BPKP tetap menampilkan indikator yang berlaku untuk mode tersebut. Kartu dapat dibuka dengan klik, Enter, atau spasi.
- Ikon antarmuka memakai SVG lokal. Transisi menu dan indikator memakai perubahan posisi, skala, dan tingkat transparansi. Tampilan mengikuti pengaturan pengurangan gerak pada perangkat.
- Draf isian baru dan antrean simpan lokal dipisahkan menurut akun. Jika peramban menemukan draf atau isian lama tanpa informasi pemilik, pilih pemulihan hanya saat masuk dengan akun pemiliknya. Memilih Batal membiarkan data lama tersimpan.

## Memasang ke lingkungan yang sudah ada

1. Ekstrak ZIP. Gunakan folder yang berisi `wrangler.toml` dan `package.json` sebagai akar proyek. Simpan revisi kode dan cadangan data yang aktif sebelum mengganti versi.
2. Uji dahulu pada lingkungan terpisah. Konfigurasi bawaan masih menunjuk ke nama layanan dan pengenal sumber daya yang sama dengan ZIP awal. Untuk uji tulis, arahkan binding pratinjau ke D1, R2, antrean, dan folder Google uji. Gunakan akun uji. Hindari menjalankan dua penjadwal terhadap sumber daya produksi yang sama.
3. Perbarui **kawal-spip-realtime** dari `realtime-worker/` dan **kawal-spip-drive-backup** dari `drive-backup-worker/` menggunakan proyek Worker yang ada. Pertahankan struktur folder karena Worker cadangan mengimpor kode dari `functions/`. Pastikan binding dan variabel rahasia masing-masing Worker tetap tersedia.
4. Perbarui **kawal-spip** melalui alur Pages yang sudah digunakan. Sertakan `functions/` dan `public/` dari revisi yang sama. Direktori keluaran Pages tetap `public`. Mengunggah hanya isi `public/` akan melewatkan pembaruan server. Perubahan ini tidak memerlukan migrasi D1 tambahan atau pengaturan ulang akun.
5. Muat ulang halaman. Coba satu unggahan Struktur dan Proses serta satu unggahan RTP. Periksa berkas di R2 lalu tunggu status selesai dan pastikan salinan yang tepat muncul di Google Drive. Status R2 tersimpan atau antrean aktif saja belum membuktikan pengiriman ke Drive berhasil.
6. Coba akun OPD, admin, auditor, PPUPD, Irban, dan BPKP. Periksa akses antar-OPD, sembilan Bagian Setda, nilai resmi, pratinjau, penggantian berkas, verifikasi, ekspor LHE, serta pergantian tahun. Bila perlu kembali ke versi sebelumnya, pulihkan revisi terkait pada Pages dan kedua Worker. Pertahankan data serta antrean yang masih diproses.

## Perubahan teknis

- Permintaan baca identik yang sedang berjalan dipakai bersama dalam satu sesi. Notifikasi yang berdekatan digabung. Jika identitas OPD diketahui, server memeriksa cakupan akun lalu mengirim baris yang berubah. Perubahan keanggotaan dan data yang tidak sesuai memicu pemuatan lengkap.
- Pembaruan tertunda ketika pengguna sedang mengedit. Perubahan berurutan pada kolom yang sama dikirim sesuai urutan. Baris yang tidak berubah tetap berada di tabel. Saat pengguna membuka ringkasan, aplikasi menunda pembuatan tabel OPD.
- Maksimal dua permintaan unggahan biner berjalan bersamaan per tab agar permintaan simpan dapat berjalan sendiri. Antrean IndexedDB membaca berkas satu per satu. Indikator unggah berubah ketika jumlah berkas berubah.
- Pendaftaran pekerjaan cadangan digunakan kembali setelah objek R2 diperiksa. Jalur pemulihan, kirim ulang berdasarkan ID, validasi akses, dan antrean cadangan tetap tersedia. Impor pemeriksaan OAuth pada Worker cadangan disambungkan ke fungsi validasi token dan folder yang sudah ada.
- Penyegaran otomatis nilai kertas kerja memakai hasil yang masih baru untuk sumber yang sama. Identitas protokol master PM dipertahankan agar pemeriksaan versi yang ada tetap berlaku.

## Pengujian yang dapat diulang

Jalankan perintah dari akar proyek. Lingkungan pemeriksaan menggunakan Node.js 24 dan Python 3.12. Skrip uji memakai modul bawaan. Tidak diperlukan kredensial produksi.

```sh
npm test
npm run test:ui
npm run test:load
```

Perintah pertama menjalankan 48 rangkaian pemeriksaan, termasuk dua perintah setelahnya. Pemeriksaan lama diperbarui agar mengenali sesi per tab, modul pratinjau terpisah, kompilasi ke sel yang sudah ada, kunci versi aset, dan tombol kirim ulang yang meneruskan tugas ke server. Pengujian integrasi menggunakan akun serta data sintetis.

| Pemeriksaan lokal | Hasil |
| --- | --- |
| Antarmuka dengan simulasi DOM | 28 baris × 30 kolom, 10 indikator, enam peran, filter dan dua mode tampilan |
| Pembaruan berdekatan | 300 notifikasi atas tiga OPD digabung menjadi satu permintaan. Penggantian satu baris mempertahankan 27 baris lain |
| Tahap 1 dengan 120 sesi OPD | 40 unggahan, 40 penyimpanan kolom, 40 pembacaan. Seluruh sesi membaca ulang data sesuai cakupan |
| Tahap 2 dengan 120 sesi yang sama | 120 tambahan unggahan serentak, enam per OPD pada parameter yang sama di 20 OPD uji |
| Penyimpanan simulasi | 160 objek berukuran 256 KiB per objek dan 160 pekerjaan cadangan setelah kedua tahap |
| Kendali antrean SQLite | 100 pekerjaan berbeda dan 25 permintaan serentak untuk satu ID. Satu pemroses memperoleh kunci untuk ID yang sama |
| Setda dan Pemda | Uji sembilan bagian, perlindungan rumus induk, pembatasan antarbagian dan 700 kombinasi parameter serta predikat Pemda |

Pengujian menggunakan kode server aplikasi dengan SQLite lokal, simulasi R2, antrean, notifikasi, dan respons Google. Uji antarmuka dijalankan dengan simulasi DOM. Peramban grafis tidak dapat membuka server pengujian. Belum ada pengukuran langsung pada layar ponsel atau laptop, kapasitas Cloudflare, waktu transfer Google Drive, maupun FPS produksi.

Untuk menilai target 60 FPS, buka **Daftar OPD** pada perangkat yang akan digunakan dan rekam gulir mendatar, pergantian menu, serta pengisian saat unggahan berlangsung di panel Performance peramban. Satu bingkai pada 60 FPS memiliki waktu sekitar 16,7 ms. Ulangi dengan jaringan kantor dan ukuran dokumen yang biasa dipakai. Amati juga kegagalan HTTP 429 dan 5xx, waktu simpan, dan usia antrean tertua. Pratinjau HTML terpisah menyediakan uji gulir lokal selama enam detik dengan data simulasi.

## Penataan berkas

Sebanyak 41 berkas dikeluarkan dari salinan ini, termasuk laporan uji lama, catatan perubahan yang sudah diterapkan, skrip penambal satu kali, dan berkas publik tanpa rujukan di kode. Lima berkas publik tersebut adalah `drive-health.css`, `risk-templates/h`, `kk-pm-master.json`, `kk-pm-workpaper-master.json`, dan `qa-apip-master.json`. Jika ada integrasi di luar repositori yang mengakses alamat tersebut secara langsung, salin berkas terkait dari ZIP asli sebelum penerapan.

Panduan terdahulu berada di `docs/panduan/` dan catatan teknis terdahulu di `docs/riwayat/`. Gunakan dokumen lama sesuai tanggalnya. Templat Excel, master JSON yang dipakai aplikasi, pustaka vendor, konfigurasi binding, dan skrip basis data dipertahankan.

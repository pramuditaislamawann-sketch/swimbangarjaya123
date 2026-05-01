# Production Checklist

## Sebelum deploy
- [ ] `npm install` berhasil tanpa error
- [ ] `npm run lint:config` lolos
- [ ] `npm test` lolos
- [ ] `npm run test:integration` lolos
- [ ] Environment variable sudah diisi (`DB_PROVIDER`, `DATABASE_URL` bila Postgres, `PGSSL` bila perlu)
- [ ] Akun demo sudah diganti atau dinonaktifkan
- [ ] File log sudah punya lokasi yang jelas (`LOG_DIR` bila perlu)

## Saat deploy
- [ ] Health check diarahkan ke `/api/health`
- [ ] Jalankan `npm run healthcheck` setelah service aktif
- [ ] Pastikan storage yang aktif sesuai target (`sqlite` atau `postgres`)
- [ ] Pastikan endpoint admin system status bisa dibuka oleh admin
- [ ] Pastikan request log dan app log mulai terisi

## Setelah deploy
- [ ] Login admin berhasil
- [ ] Bootstrap dashboard berhasil
- [ ] Buat murid baru dan cek audit log
- [ ] Export laporan murid berhasil
- [ ] Cek `/api/admin/system/status` untuk uptime, memory, dan request count
- [ ] Cek `/api/admin/system/logs?type=app` dan `type=request`
- [ ] Pastikan backup database aktif bila memakai Postgres produksi

## Rekomendasi produksi lanjutan
- [ ] Ganti auth ke session store/JWT yang lebih matang bila trafik membesar
- [ ] Tambah reverse proxy rate limit di level platform
- [ ] Tambah monitoring eksternal (UptimeRobot, Better Stack, Grafana, atau sejenisnya)
- [ ] Tambah alert saat healthcheck gagal
- [ ] Tambah test e2e browser di CI penuh

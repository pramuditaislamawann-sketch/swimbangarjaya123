# Swim Bangar Online App

Versi ini melanjutkan aplikasi sebelumnya dengan fondasi yang lebih matang dan sekarang **bisa berjalan langsung dengan SQLite atau PostgreSQL/Supabase**.

## Yang baru di versi ini
- runtime storage sekarang mendukung **SQLite** dan **PostgreSQL** lewat `DB_PROVIDER`
- backend tetap kompatibel dengan mode lokal ringan (`sqlite`)
- backend bisa dijalankan langsung ke **PostgreSQL / Supabase** dengan `DATABASE_URL`
- audit log tetap aktif di kedua mode storage, sekarang bisa difilter dan di-export ke CSV
- password tetap di-hash, session punya masa berlaku, dan ada pembatasan login gagal
- frontend mulai dipecah menjadi modul terpisah:
  - `frontend/state.js`
  - `frontend/api.js`
  - `frontend/forms.js`
  - `frontend/ui.js`
  - `frontend/utils.js`
- server sekarang bisa diekspor dan dijalankan dari test integrasi
- ada **integration test** untuk health, login/logout, bootstrap, CRUD murid, role restriction, dan export laporan
- ada aset schema dan export untuk memudahkan migrasi data

## Menjalankan aplikasi
### Mode lokal default (SQLite)
```bash
npm install
npm start
```

### Mode PostgreSQL / Supabase
1. Siapkan database PostgreSQL atau project Supabase
2. Pastikan schema dibuat otomatis saat server start, atau jalankan `sql/postgres_schema.sql`
3. Set environment:
```bash
DB_PROVIDER=postgres
DATABASE_URL=postgresql://user:password@host:5432/dbname
PGSSL=require
```
4. Jalankan:
```bash
npm install
npm run start:postgres
```

Buka:
```bash
http://localhost:3000
```

## Akun demo
- Admin: `admin` / `admin123`
- Coach: `dimas` / `coach123`
- Murid: `alya` / `123456`

## Penyimpanan data
- Saat pertama kali jalan, data akan dibaca dari `db.json` untuk bootstrap awal bila storage masih kosong
- Mode SQLite memakai file `swimbangar.sqlite`
- Mode PostgreSQL memakai tabel JSONB yang disiapkan otomatis saat start
- Untuk testing, path database SQLite sekarang bisa dioverride lewat `APP_ROOT_DIR` atau `SQLITE_PATH`

## Script tambahan
```bash
npm test
npm run test:unit
npm run test:integration
npm run export:postgres
npm run lint:config
npm run start:sqlite
npm run start:postgres
```

## Catatan penting
- Mode **SQLite** paling mudah untuk lokal/demo
- Mode **PostgreSQL/Supabase** lebih cocok untuk deploy online multi-device yang lebih stabil
- Frontend sekarang sudah mulai modular, tetapi belum sepenuhnya component-based seperti React/Vite
- Integration test baru akan berjalan setelah `npm install` karena membutuhkan dependency runtime server seperti `express`


## Monitoring dan logging
Versi ini sekarang punya monitoring dasar di server:
- request log JSONL di `logs/requests.log`
- app log JSONL di `logs/app.log`
- error log JSONL di `logs/errors.log`
- endpoint admin:
  - `GET /api/admin/system/status`
  - `GET /api/admin/system/logs?type=app|request|error`

Health check manual:
```bash
npm run healthcheck
```

## Checklist launch
Lihat file `PRODUCTION_CHECKLIST.md` untuk urutan pengecekan sebelum, saat, dan sesudah deploy.

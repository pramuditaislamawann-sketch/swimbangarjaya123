# Panduan GitHub & Hosting Swim Bangar

Aplikasi ini memakai Node.js/Express dan API backend, jadi GitHub Pages saja tidak cukup untuk menjalankan seluruh aplikasi. GitHub dipakai sebagai tempat repository, lalu repository dihubungkan ke hosting Node.js seperti Render, Railway, Fly.io, VPS, atau layanan serupa.

## 1. Upload ke GitHub

```bash
git init
git add .
git commit -m "Initial Swim Bangar app"
git branch -M main
git remote add origin https://github.com/USERNAME/NAMA-REPO.git
git push -u origin main
```

Jangan commit file `.env`, `node_modules/`, file `.sqlite`, folder `logs/`, atau export data runtime.

## 2. Jalankan lokal sebelum push

```bash
npm ci
npm run lint:config
npm run test:unit
npm start
```

Buka:

```bash
http://localhost:3000
```

## 3. Hosting dari GitHub ke Render

1. Buat repository GitHub dari folder ini.
2. Buka Render dan pilih **New Web Service**.
3. Connect repository GitHub.
4. Gunakan konfigurasi:
   - Build command: `npm ci`
   - Start command: `npm start`
   - Health check path: `/api/health`
   - Node version: `22.16.0`
5. Tambahkan environment variables di dashboard hosting:

```env
NODE_ENV=production
DB_PROVIDER=postgres
DATABASE_URL=postgresql://USER:PASSWORD@HOST:5432/DATABASE
PGSSL=require
```

Untuk produksi, gunakan PostgreSQL/Supabase. SQLite hanya cocok untuk lokal/demo karena data bisa hilang pada hosting yang filesystem-nya ephemeral.

## 4. Database PostgreSQL / Supabase

Jika memakai Supabase:

1. Buat project Supabase.
2. Ambil connection string PostgreSQL.
3. Set `DB_PROVIDER=postgres`.
4. Set `DATABASE_URL` di dashboard hosting.
5. Set `PGSSL=require`.

Schema akan dibuat otomatis saat server start. Alternatifnya, jalankan isi file `sql/postgres_schema.sql` di SQL editor database.

## 5. Checklist sebelum repository dibuat public

- Ganti semua password demo/default.
- Jangan commit `.env` berisi rahasia.
- Jangan commit database produksi, file `.sqlite`, atau export data murid.
- Pastikan nomor rekening dan data sensitif hanya di environment variable hosting, bukan di file repository public.
- Jalankan `npm run lint:config` dan `npm run test:unit`.
- Setelah deploy, cek `/api/health`.

## 6. Catatan GitHub Pages

GitHub Pages hanya bisa menjalankan frontend statis. Karena aplikasi ini butuh server Node.js untuk login, database, invoice, export, dan API, GitHub Pages tidak bisa menjalankan aplikasi penuh. Gunakan GitHub sebagai repository, lalu deploy ke hosting Node.js.

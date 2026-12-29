# Checklist Deploy Produksi SaaS — Fahinex POS

Panduan ringkas untuk menerbitkan Fahinex POS dari repository ke 1 VPS Cloud multi-tenant tanpa beban stack legacy (`n8n`/`waha`).

## 1. Spesifikasi Minimal VPS
- **2–4 vCPU, 4 GB RAM, 40 GB SSD**, Ubuntu 22.04/24.04 LTS.
- Firewall hanya membuka port `22` (SSH key only) dan `80`/`443` (atau tanpa port publik jika memakai Cloudflare Named Tunnel).

## 2. Siapkan Environment & Deploy Stack Inti
1. Salin `.env.saas.example` ke `.env`, isi minimal:
   - `POSTGRES_PASSWORD`, `JWT_SECRET` (`openssl rand -hex 32`), `PLATFORM_ADMIN_SECRET` (`openssl rand -hex 32`).
   - `APP_PUBLIC_URL=https://pos.domainanda.com`.
   - `RESEND_API_KEY` dan `EMAIL_FROM` agar email reset password berjalan.
   - Pastikan `REQUIRE_EXPLICIT_TENANT_MEMBERSHIP=true`, `PG_ENFORCE_RLS_ROLE=true`, `TRUST_PROXY_HEADERS=true`.
2. Jalankan PostgreSQL + Web App:
   ```bash
   docker compose -f docker-compose.saas.yml up -d --build
   ```
   (Tambahkan `--profile tunnel` bila memakai Cloudflare Named Tunnel dan isi `CLOUDFLARE_TUNNEL_TOKEN` + `TRUST_CLOUDFLARE_HEADERS=true`.)
3. Terapkan migrasi & verifikasi:
   ```bash
   docker compose -f docker-compose.saas.yml run --rm --no-deps pos_nextjs node scripts/migrate.mjs
   docker compose -f docker-compose.saas.yml run --rm --no-deps pos_nextjs node scripts/assert-schema.mjs
   curl -fsS http://127.0.0.1:3000/api/health
   ```

## 3. Reverse Proxy TLS (Caddy / Nginx / Cloudflare Tunnel)
- Jika memakai **Caddy**, cukup 3 baris:
  ```caddyfile
  pos.domainanda.com {
      reverse_proxy 127.0.0.1:3000
  }
  ```
- Jika memakai **Cloudflare Named Tunnel**, arahkan public hostname `pos.domainanda.com` ke `http://pos_nextjs:3000` (tanpa membuka port 80/443 di VPS).

## 4. Jadwalkan Backup Otomatis Off-Site (S3 / Cloudflare R2)
1. Pasang `rclone` atau `aws` CLI dan konfigurasi remote storage terpisah.
2. Isi `BACKUP_S3_URI` (mis. `r2:fahinex-backups/postgres`).
3. Jalankan installer cron:
   ```bash
   bash scripts/install-backup-cron.sh
   ```
4. Uji restore berkala minimal 1×/bulan dengan `bash scripts/restore-db-verify.sh`.

## 5. Rilis Desktop Installer (GitHub Actions)
Di **Repository Settings → Secrets and variables → Actions**, isi:
- **Variables:**
  - `FAHINEX_DEFAULT_SERVER_URL`: `https://pos.domainanda.com` (embedded saat compile sehingga klien tidak perlu mengetik URL server secara manual).
  - `FAHINEX_UPDATER_ENDPOINTS`: `https://github.com/<org>/<repo>/releases/latest/download/latest.json` (atau CDN HTTPS Anda).
- **Secrets (opsional saat pilot, wajib sebelum penjualan publik massal):**
  - `TAURI_SIGNING_PRIVATE_KEY`, `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`, `TAURI_SIGNING_PUBLIC_KEY` (untuk mengaktifkan auto-updater Tauri).
  - `WINDOWS_CERTIFICATE` (base64 `.pfx`) & `WINDOWS_CERTIFICATE_PASSWORD` (menghilangkan peringatan SmartScreen "Unknown Publisher").
  - `APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY`, `APPLE_API_*` (signing & notarization macOS).
- Push tag `desktop-v0.1.x` untuk membangun installer Windows (online + offline), macOS, dan Linux secara otomatis.

## 6. Operasional Klien Berbayar Pertama (1–20 Toko)
- Pemilik toko mendaftar lewat `/signup` (trial 14 hari default paket Starter).
- Penagihan dilakukan manual (transfer bank/QRIS bisnis Anda); aktivasi, upgrade paket, atau perpanjangan masa aktif dilakukan lewat `/platform-admin`.
- Toko Non-PKP tidak perlu menyentuh pengaturan pajak (default OFF). Toko PKP/F&B mengaktifkan `PPN`/`PB1` + NPWP di **Admin → Pengaturan Toko**.

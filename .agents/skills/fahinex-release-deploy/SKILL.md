---
name: fahinex-release-deploy
description: >-
  Prepares complete post-code ship, commit, push, VPS SaaS migration/deploy,
  and desktop-v* release commands for Fahinex POS. Use whenever code changes
  are finished or the user asks for commit, deploy, or release commands.
---

# Fahinex POS Release & Deploy Runbook

Never stop at `git commit`. Include every step triggered by the diff in a ready-to-copy sequence, and flag any skipped/blocked step explicitly.

## Step 1: Atomic Commit & Push (Windows PowerShell 5.1)

- Use `;` (never `&&` or `||`).
- Always double-quote dynamic Next.js route paths containing brackets (e.g. `"app/app/api/products/[id]/route.ts"`).
- Split atomic commits by domain (`feat(db)`, `feat(platform)`, `feat(rbac)`, `feat(inventory)`, `feat(loyalty)`, `test(qa)`, etc.).
- Append `git push origin main` after the final commit.

## Step 2: Production VPS SaaS Deploy (`/opt/fahinex-pos`)

Include when any `app/`, `db/`, or `docker-compose.saas.yml` file changed:

- SSH to `root@202.10.46.46` with `$env:USERPROFILE\.ssh\fahinex_vps_ed25519` and normalize CRLF (`tr -d '\r' | bash -s`).
- `cd /opt/fahinex-pos && git pull --ff-only origin main`
- When `app/migrations/*.sql` changed:
  1. Run backup: `bash scripts/backup-db-scheduled.sh`
  2. Build image first: `docker compose -f docker-compose.saas.yml build pos_nextjs`
  3. Apply migrations: `docker compose -f docker-compose.saas.yml run --rm --no-deps pos_nextjs node scripts/migrate.mjs`
  4. Recreate container: `docker compose -f docker-compose.saas.yml up -d --no-deps --force-recreate pos_nextjs`
- When no migration changed: `docker compose -f docker-compose.saas.yml up -d --build pos_nextjs`
- Always verify: `docker compose -f docker-compose.saas.yml ps` and `curl -fsS https://pos.fahinex.com/api/health`.

## Step 3: Desktop Release (Only When `desktop/` Changed)

- Check ALL 4 Rust targets with `$env:CARGO_TARGET_DIR = "D:\My Web\Warung-Rafilah\desktop\target"`:
  1. `desktop/crates/pos-core/Cargo.toml`
  2. `desktop/crates/pos-hardware/Cargo.toml`
  3. `desktop/src-tauri/Cargo.toml` (use `-j 1` on low virtual-memory machines)
  4. `desktop/native-gui/Cargo.toml`
- Bump semver consistently across all 6 manifests + `desktop/package-lock.json` BEFORE tagging:
  - `desktop/package.json`
  - `desktop/package-lock.json` (root + `packages[""]` versions)
  - `desktop/src-tauri/tauri.conf.json`
  - `desktop/src-tauri/Cargo.toml`
  - `desktop/crates/pos-core/Cargo.toml`
  - `desktop/crates/pos-hardware/Cargo.toml`
  - `desktop/native-gui/Cargo.toml`
- Commit the version bump, `git push origin main`, then create & push tag `desktop-vX.Y.Z` to trigger `.github/workflows/build-desktop.yml`.
- If a crate fails or needs a pre-release fix, block the tag step and report it explicitly.

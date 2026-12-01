# Ledgerly local document retention

Incoming invoice originals, generated XRechnung/ZUGFeRD/PDF artifacts, and DATEV files use private local temporary storage by default, or an optional private S3-compatible temporary bucket for multiple API instances. The API database stores identifiers, processing metadata, digests and expiry references; new invoice drafts stay in browser local storage. Full KoSIT reports are returned during processing but are not retained as-is. Temporary document downloads expire after `LEDGERLY_DOWNLOAD_TTL_MINUTES` (default 60); API cleanup runs every five minutes. Users must download and retain their originals and outputs in their own document system. Browser downloads cannot silently choose an arbitrary folder.

Historical archive entries from older versions can remain in existing SQLite databases. New uploads are not written to the legacy `archive_records` table. The legacy archive endpoints are read-only; `/api/archive` POST returns 410.

## Runtime layout

- `backend/server.mjs`: Express REST boundary and workspace-scoped routes.
- `backend/db.mjs`: PostgreSQL production adapter and Node 24 SQLite local-development adapter.
- `backend/workflows/`: independent parsers, invoice model, PDF rendering, temporary file store, OCR, quality checks, KoSIT and Mustang adapters, email, DATEV.
- `app/`: Next.js static export frontend; existing page workflows are retained under the static public path while being migrated.
- `Dockerfile.kosit`: Java 21 + checksum-pinned KoSIT Validator 1.6.3 and official XRechnung 3.0.2 config.
- `Dockerfile.api`: Node 24 + Java runtime for Mustang and PDF/OCR system utilities.
- `Dockerfile.frontend`: static Next export served by Nginx.
- `compose.yaml`: private validator, API and frontend local deployment.

## Local run

1. Install Node 24 and Java 21 or newer.
2. Run `npm ci`.
3. Run `npm run setup:kosit`, `npm run setup:mustang`, and `npm run setup:secrets`.
4. Start KoSIT in one terminal with `npm run start:kosit`.
5. Start the API in another terminal with `npm run api`.
6. Start the static legacy frontend with `python -m http.server 8000` and open `http://localhost:8000/onboarding.html`. `npm run dev:web` runs the Next.js dashboard separately.
7. Run `npm run test:kosit` and `npm run test:unit`.

## Production deployment limits

The Render Blueprint uses private PostgreSQL 16 and defaults to one API instance. Shared PostgreSQL fixed-window rate limits are implemented; API scaling also requires `TEMP_S3_BUCKET` for short-lived downloads. The API refuses a declared count above one if either shared dependency is missing. See `DEPLOYMENT.md` for provider setup, lifecycle and cross-instance smoke-test instructions. Render, S3, SMTP and Stripe credentials are not included; deploy and provider operations have not been claimed as externally tested.

Automatic off-site database backups are disabled until `BACKUP_S3_BUCKET`, credentials/role and `BACKUP_ENCRYPTION_PASSWORD` are configured. When configured, encrypted PostgreSQL snapshots are uploaded at the configured interval and remote generations are pruned. Test recovery on a separate empty database before production.

## Validation limits

KoSIT provides technical checks against the configured official XRechnung ruleset. Mustang validates and packages ZUGFeRD/Factur-X. OCR of ordinary PDFs provides review candidates only; it is not structured e-invoice validation. An accepted technical validation does not certify legal validity, factual correctness, or absence of fraud. No certification claim is made.

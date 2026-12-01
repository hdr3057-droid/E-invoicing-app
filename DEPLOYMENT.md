# Production deployment and recovery

## Current deployment shape

`render.yaml` provisions a private KoSIT Validator service, one API web service, a static Next.js frontend, and a private Render PostgreSQL 16 database in Frankfurt. The API applies versioned SQL migrations at startup under a PostgreSQL advisory lock. PostgreSQL is reachable only over Render's private network. Render supplies the KoSIT internal hostname and port to the API through a Blueprint service reference. Production defaults to one API instance. API replicas can share rate-limit state in PostgreSQL; temporary invoice files are shared only when `TEMP_S3_BUCKET` is set. The application rejects `API_INSTANCE_COUNT > 1` without both PostgreSQL and that bucket. Change the environment count and Render instance count together.

The API image includes Java 21, Mustang CLI 2.26.0, PDF text/OCR tools, and PostgreSQL 16 `pg_dump`/`pg_restore`. The KoSIT container carries the pinned validator and XRechnung configuration. No permanent invoice originals or generated artifacts are written to PostgreSQL or object storage by current workflows. The database stores tenant/account/customer/invoice metadata, compact validation outcomes, hashes, audit records, and expiry paths for temporary files.

## Render deployment

1. Push this project to the GitHub repository and create a Render Blueprint from its `render.yaml`.
2. Render creates the Frankfurt PostgreSQL 16 instance, KoSIT private service, API, and frontend. The API's `DATABASE_URL` is linked to the internal database connection string; database external access is disabled. Render's Blueprint `sync: false` fields are prompted at initial creation; when adding one later, enter it manually in the service Environment settings.
3. In the API service's environment settings, set:
   - `LEDGERLY_ENCRYPTION_KEY`: Render generates this 256-bit secret in the Blueprint. Preserve it across redeployments; SMTP credentials cannot be decrypted if it changes.
   - `BACKUP_S3_BUCKET`: a dedicated private S3-compatible backup bucket.
   - `TEMP_S3_BUCKET`: a separate private bucket for short-lived invoice downloads. Leave it unset to keep single-instance local temp storage.
   - `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`: a least-privilege identity for the required backup and temporary prefixes, or a host-provided workload identity. Do not reuse a broad administrator key.
   - `BACKUP_ENCRYPTION_PASSWORD`: a unique secret with at least 24 characters. Save it in an independent password manager; it is required to decrypt backups.
   - `WEB_ORIGINS`: the exact public frontend origin (scheme and host only). Update this if you use a custom domain.
   `AWS_REGION`, backup prefix/retention, temporary prefix, download TTL, `API_INSTANCE_COUNT=1`, `KOSIT_URL`, `TRUST_PROXY` and the frontend API URL have Blueprint defaults. Set `TEMP_S3_ENDPOINT` only for a compatible non-AWS provider and set `TEMP_S3_FORCE_PATH_STYLE=true` only if that provider requires it.
4. Wait for `/healthz` to return 200 and inspect `/api/health` for `databaseConnected: true`, KoSIT running, and Mustang configured. KoSIT must remain private.
5. Open the public HTTPS frontend and verify registration, login, customer/profile setup, invoice generation/validation and downloads. Add a custom domain only after updating `WEB_ORIGINS` and `NEXT_PUBLIC_API_URL` to the exact production origins; rebuild the static frontend after changing its API URL.
6. Configure SMTP inside each workspace's Settings and send only to a controlled test mailbox. Configure Stripe in test mode before enabling paid subscriptions.
7. Create and restore an actual off-site database backup into a separate empty PostgreSQL database before accepting customer data. Before enabling multiple API instances, configure and test the temporary bucket, then set `API_INSTANCE_COUNT` to the same count as Render's API instance setting.

The Render Blueprint's account-owned secrets and bucket names are manual. The web/static service URLs in the Blueprint use Render's default names; if Render assigns different domains, update `WEB_ORIGINS` and rebuild the frontend with the exact `NEXT_PUBLIC_API_URL`. Render access, account creation, DNS, mail provider, Stripe account, and real deployment checks require the owner's account access.

## Local development and Docker

Regular local development keeps SQLite for simplicity: `npm ci`, `npm run api`, and the existing local frontend instructions in `WORKFLOW-ARCHITECTURE.md`. For the production-like container topology, install Docker Desktop and Compose v2, copy `.env.production.example` to `.env`, set `POSTGRES_PASSWORD` to a long random alphanumeric value, and run:

```powershell
docker compose up --build
```

The API waits for PostgreSQL and KoSIT health, then applies migrations. Frontend is at `http://localhost:8080`, API health at `http://localhost:3001/healthz`. KoSIT is not published to the host. Set `NEXT_PUBLIC_API_URL` before the frontend build when using a non-default API address.

## Existing SQLite data migration

Do not point the PostgreSQL API at SQLite. Back up the existing SQLite file first. Provision a new empty PostgreSQL database, set `DATABASE_URL` to it, and run:

```powershell
npm run migrate:postgres -- "C:\path\to\ledgerly.sqlite"
```

The migration refuses a populated destination and runs its data copy in one transaction. It preserves users/password hashes, workspaces/memberships, sessions, subscriptions, customers, invoice metadata, compact validation results, SMTP ciphertext, delivery/export metadata, archive metadata and audit hashes. It does not migrate `temporary_documents`, temporary paths, or payload bytes from invoice artifacts, exports or historical archive rows. The existing `LEDGERLY_ENCRYPTION_KEY` must be preserved to use migrated SMTP credentials. For Render, allow external database access only temporarily for the migration, use the external connection string from a trusted machine, then restore `ipAllowList: []`/disable external access. Alternatively import through a one-off service on Render's private network.

Startup migrations run automatically and are recorded in `schema_migrations`. They create the schema, append-only legacy archive metadata triggers, Stripe webhook event-deduplication table, and shared rate-limit table. Back up before applying schema changes.

## Environment variables

| Variable | Purpose | Required when |
|---|---|---|
| `DATABASE_URL` | PostgreSQL connection string; production startup fails without it | Production API |
| `LEDGERLY_DB_PATH` | Local SQLite file | Local development only |
| `API_HOST`, `PORT`/`API_PORT` | Bind host/port; Render supplies `PORT` | API runtime |
| `WEB_ORIGINS` | Comma-separated exact browser origins allowed by CORS | Production API |
| `NEXT_PUBLIC_API_URL` | API origin compiled into the static frontend | Frontend build |
| `KOSIT_URL` / `KOSIT_HOSTPORT` | Private KoSIT URL locally or Render service-reference host and port | XML invoice validation |
| `MUSTANG_CLI_JAR` | Mustang executable JAR path | ZUGFeRD workflows; image default is set |
| `LEDGERLY_ENCRYPTION_KEY` | Random 32-byte AES key for workspace SMTP passwords | SMTP settings/delivery |
| `LEDGERLY_TEMP_DIR`, `LEDGERLY_DOWNLOAD_TTL_MINUTES` | Private short-lived files and expiry | API document processing |
| `TEMP_S3_BUCKET`, `TEMP_S3_PREFIX` | Shared, encrypted temporary invoice/download objects; maximum app TTL is 24 hours | More than one API instance |
| `TEMP_S3_ENDPOINT`, `TEMP_S3_FORCE_PATH_STYLE` | S3-compatible endpoint options for temporary files | Non-AWS temporary storage |
| `API_INSTANCE_COUNT` | Declared API instance count; >1 requires PostgreSQL and `TEMP_S3_BUCKET` | API scaling |
| `RATE_LIMIT_HASH_KEY` | Stable secret HMAC key so shared rate buckets do not contain raw IPs | Render generates it |
| `BACKUP_S3_BUCKET`, `AWS_REGION`, AWS credentials/role | Off-site encrypted database snapshots | Automated backups |
| `BACKUP_S3_ENDPOINT`, `BACKUP_S3_FORCE_PATH_STYLE` | Optional S3-compatible provider endpoint and path-style setting | Non-AWS S3-compatible storage |
| `BACKUP_ENCRYPTION_PASSWORD` | AES-256-GCM backup key material (minimum 24 chars) | Automated backup and restore |
| `BACKUP_S3_PREFIX`, `BACKUP_S3_RETENTION`, `BACKUP_INTERVAL_HOURS` | Remote prefix, retained generations and interval | Backup policy |
| `BACKUP_LOCAL_DIR`, `BACKUP_LOCAL_RETENTION` | Local encrypted copy location/count | Backup policy; container local disk is ephemeral |
| `STRIPE_SECRET_KEY` | Stripe API secret | Hosted subscription checkout |
| `STRIPE_WEBHOOK_SECRET` | Stripe signature secret | Stripe webhooks |
| `STRIPE_PRICE_BUSINESS_MONTH`, `STRIPE_PRICE_BUSINESS_YEAR`, `STRIPE_PRICE_SCALE_MONTH`, `STRIPE_PRICE_SCALE_YEAR` | Stripe recurring price IDs | Corresponding paid plans |
| `TRUST_PROXY` | Trust one hosting proxy hop so rate limits use client IP | Render API (`1`) |

Never commit `.env`, database URLs, SMTP passwords, Stripe keys, AWS credentials, or backup passwords. Rotate an encryption key only with a planned re-encryption of stored SMTP secrets and retain the old backup password for backups already made.

## Shared temporary storage and API scaling

Temporary S3 objects are private, use server-side AES-256 encryption, have random keys beneath `TEMP_S3_PREFIX`, and are only read by authenticated workspace-scoped API routes after the metadata row's expiry and tenant scope are checked. The app deletes expired objects every five minutes. The provider must accept the S3 AES256 server-side-encryption request; incompatible providers fail the upload rather than silently storing the object without that setting. Configure a bucket lifecycle rule on the temporary bucket's prefix to expire current objects after **1 day** as an independent cleanup backstop. Keep bucket versioning disabled, or also expire noncurrent versions and delete markers; do not enable Object Lock or retention on this bucket. Keep this bucket separate from the encrypted backup bucket and never grant backup retention policies to invoice objects. The API identity needs only `s3:PutObject`, `s3:GetObject`, and `s3:DeleteObject` on `arn:aws:s3:::<temporary-bucket>/<prefix>/*` (plus any provider-specific multipart permissions only if required). No bucket listing permission is used for temporary files.

To enable a second API instance: create the private temporary bucket and lifecycle rule; add `TEMP_S3_BUCKET`, its prefix and credentials/role to the API service; verify one generated file can be downloaded through the other instance and that expiry returns HTTP 410; then set `API_INSTANCE_COUNT=2` and scale the Render API service to two paid instances. PostgreSQL-backed fixed-window rate counters are shared across those instances; IPs are HMACed using the stable `RATE_LIMIT_HASH_KEY`. Do not change the API count environment variable without changing the actual service count. Local development without a configured bucket continues to use private per-process files and must stay at one API instance.

The app does not create or modify bucket lifecycle policies. Set and review those in the S3-compatible provider console before turning on replicas. The automatic five-minute application cleanup and provider lifecycle cleanup are complementary; a provider lifecycle action may run later than its nominal one-day age.

For AWS S3, use two private buckets (one for encrypted DB backups and another for temporary invoice files), block all public access, enable default bucket encryption, and keep Object Lock off for the temporary bucket. Create an IAM policy scoped to those bucket ARNs: backup bucket `s3:ListBucket` with an `s3:prefix` restriction to `ledgerly/database/*`, and `s3:PutObject`, `s3:GetObject`, `s3:DeleteObject` only on `arn:aws:s3:::<backup-bucket>/ledgerly/database/*`; temporary bucket `s3:PutObject`, `s3:GetObject`, `s3:DeleteObject` only on `arn:aws:s3:::<temp-bucket>/ledgerly/temporary/*`. Put the resulting access key/secret into Render's API environment, never source control. An AWS workload identity can replace static keys if the hosting environment provides one.

In the temporary bucket's S3 Lifecycle configuration, add a rule filtered to `ledgerly/temporary/` that expires current objects after 1 day. If bucket versioning is enabled, add expiration for noncurrent versions and expired delete markers too; otherwise a normal delete can leave older versions retained. Prefer leaving versioning disabled on this disposable temp bucket. This is only a safety backstop: application metadata uses the shorter exact expiry (default one hour), the app checks it on reads, and a worker sweep deletes expired objects every five minutes. For the backup bucket, versioning is useful, but set a separate lifecycle for noncurrent backup versions and review it against your recovery policy.

## Backups and disaster recovery

The API takes one encrypted snapshot shortly after startup and every `BACKUP_INTERVAL_HOURS` (default 24) when bucket and password are configured. PostgreSQL backups use PostgreSQL 16 custom-format dumps; local SQLite development uses `VACUUM INTO`. The dump is encrypted with AES-256-GCM, uploaded with S3 server-side encryption, and checked with object size and SHA-256 metadata. The app keeps the newest configured remote generations and a bounded local encrypted set. The S3 identity needs `s3:ListBucket` on the bucket plus `s3:PutObject`, `s3:GetObject` (also used for HEAD verification), and `s3:DeleteObject` on the configured prefix (delete is used for generation pruning). Use a dedicated private bucket with versioning and a lifecycle policy that expires old object versions; the application's deletion of old keys does not remove older versions in a versioned bucket.

Manual backup:

```powershell
npm run backup:database
```

Restore to a **new empty database** only:

```powershell
$env:BACKUP_ENCRYPTION_PASSWORD = "<retrieve from your secret manager>"
$env:RESTORE_DATABASE_URL = "<connection string for a newly created empty database>"
$env:PG_RESTORE_BIN = "C:\path\to\PostgreSQL\16\bin\pg_restore.exe"
npm run restore:postgres -- "C:\path\to\ledgerly-YYYY-MM-DD.dump.enc"
```

The restore command authenticates/decrypts the backup, refuses a destination containing public tables, restores in one transaction without replacing objects, and checks required tables. Run a login, tenant isolation and health check against that restored database before switching production traffic. For SQLite backup files, `npm run restore:sqlite -- <encrypted-file> <new-file>` refuses to overwrite and runs SQLite `integrity_check`.

`BACKUP_LOCAL_DIR` on Render is ephemeral and is only a short-lived convenience; the off-site bucket is the disaster-recovery copy. A successful scheduled-upload log and a separate restore drill are required before relying on recovery. Never store the encryption password beside the backup.

## SMTP and Stripe setup

SMTP is configured per workspace in Settings: host, port, username, password, sender address and TLS mode (`STARTTLS` or implicit TLS). Plain SMTP is not accepted. The API encrypts each password at rest using `LEDGERLY_ENCRYPTION_KEY`. Test with a mailbox you control and confirm both delivery and failure reporting. There is no global SMTP credential to add to Render.

For Stripe, add the API secret and four price IDs in API environment settings, then create a webhook endpoint at `https://<api-host>/api/stripe/webhook` and add the signing secret as `STRIPE_WEBHOOK_SECRET`. Subscribe to `checkout.session.completed` and `customer.subscription.created`, `customer.subscription.updated`, and `customer.subscription.deleted`. Test checkout, cancellation and duplicate webhook delivery in Stripe test mode. Keep test/live secrets and price IDs separate.

No SMTP, Stripe, S3 account, or Render credentials are present in this repository. Their live operation has not been claimed as tested.

## Local invoice copies

Originals, generated XRechnung/ZUGFeRD/PDF files, validation reports and DATEV exports are temporary downloads and expire (default 60 minutes). Download them and store the legally required final copies in the user's chosen document archive. The application does not silently save to a user's PC and does not permanently retain the invoice files in its database or cloud object storage.

# Independent e-invoicing workflows

The application separates its static user interface, tenant-aware REST backend, invoice processing adapters and storage providers so formats and integrations can change without rebuilding the whole product.

```mermaid
flowchart LR
  UI[Next.js static UI and retained pages] --> API[Express REST API]
  API --> IN[Upload and parser<br/>UBL / CII / Mustang / OCR review candidates]
  API --> MODEL[Transient canonical invoice model]
  MODEL --> GEN[XRechnung UBL / CII / PDF]
  GEN --> VAL[KoSIT / Mustang validation]
  VAL --> TMP[Private local temp or shared S3 temp bucket<br/>download + expiry cleanup]
  API --> META[(PostgreSQL production<br/>SQLite local development)]
  API --> MAIL[Workspace SMTP adapter]
  API --> DATEV[DATEV EXTF export<br/>temporary download]
  META --> BK[pg_dump + AES-GCM encrypted S3 backup]
```

## Component boundaries

| Layer | Responsibility | Current implementation |
|---|---|---|
| Browser UI | Independent routes/screens, locally held invoice drafts, review fields and downloads | Next.js static export plus retained HTML workflow pages |
| API | Authentication, tenant scoping, request validation, orchestration, health and audit events | Express REST service |
| Canonical invoice model | Normalize invoice fields/totals before syntax generation | `backend/workflows/model.mjs` |
| Format adapters | Parse UBL/CII, extract ZUGFeRD, generate XRechnung/CII/PDF/A-3 | Independent modules in `backend/workflows/` |
| Validation | Official configured KoSIT rules and Mustang PDF/A-3 checks | Private KoSIT runtime plus Mustang CLI |
| Metadata persistence | Users, workspaces, invoices metadata, validation outcomes, settings, delivery/export/audit rows | PostgreSQL in production; SQLite in local dev |
| File processing | Uploaded input, generated document and export download until expiry | Private local temporary directory in single-instance mode; optional private S3-compatible short-lived bucket for multiple API instances; not permanent cloud/document storage |
| Backup | Database metadata snapshot, encryption, off-site retention and safe restore | PostgreSQL custom-format dump encrypted with AES-256-GCM and uploaded to S3-compatible bucket |

## Workflow boundaries

| Workflow | API | Processing and output |
|---|---|---|
| Workspace and customer settings | `/api/workspace/profile`, `/api/customers` | Tenant-scoped workspace and customer metadata |
| Incoming files | `POST /api/inbound` | UBL/CII XML, ZUGFeRD PDF/A-3 or ordinary PDF. Structured input goes to KoSIT and (for ZUGFeRD) Mustang; ordinary PDF yields OCR candidates for user correction and stays unvalidated. Original and report are temporary downloads. |
| Outgoing invoice draft | `/api/invoices` | Stores a draft identifier and metadata in the API database; detailed draft stays in this browser's local storage. |
| Generate XRechnung or ZUGFeRD | `POST /api/invoices/:id/artifacts` | Sends the selected draft for processing; generates UBL/CII/PDF, validates, and places the output in temporary storage. |
| Validation | `POST/GET /api/validation` | KoSIT outcome under the configured official ruleset; unavailable, failed or inconclusive never means accepted. |
| Email | `POST/GET /api/deliveries` | SMTP settings are encrypted per workspace; only an accepted artifact can be sent while its temporary file exists. |
| DATEV | `POST /api/exports/datev` | Builds configured EXTF output from browser-held invoices with accepted artifacts; download expires. |
| Legacy archive | `/api/archive` | New permanent archive writes are disabled; old archive metadata may be migrated, but old binaries are intentionally omitted. |

## Production data and scaling limits

PostgreSQL is required when `NODE_ENV=production`; the app refuses to start production mode with SQLite. SQL migrations are stored under `migrations/` and run at startup with a PostgreSQL advisory lock. `DATABASE_URL` selects the PostgreSQL pool; local dev defaults to SQLite.

PostgreSQL sessions and fixed-window rate-limit counters are shared across API processes; rate-limit keys contain an HMAC of the client IP rather than the raw address. Temporary files are shared only when a private `TEMP_S3_BUCKET` is configured. Startup rejects a declared `API_INSTANCE_COUNT` above one without PostgreSQL and the shared temp bucket. Keep Render at one API instance until the bucket policy, lifecycle, credentials and cross-instance download/expiry behavior have been verified. Do not put permanent invoice documents in the database or backup bucket.

The SQLite migration utility preserves accounts, workspaces, memberships, subscriptions, customers, invoice metadata, compact validation outcomes, SMTP ciphertext, delivery/export metadata and audit hash fields. It refuses non-empty targets and runs the copy transactionally. It does not migrate temporary file paths or binary payloads from invoice artifacts, exports or archive records. If historical originals are required, retrieve them from the customer's separate archive; they are not contained in the app's temporary-file backup model.

## Operations and security

- KoSIT Validator 1.6.3 and XRechnung 3.0.2 config are checksum-pinned in Docker and local setup scripts. `npm run test:kosit` checks a generated accepted document and an invalid rejected fixture.
- Mustang CLI 2.26.0 handles ZUGFeRD extraction, packaging and validation. PDFKit embeds fonts in its PDF/A-1b source before Mustang creates PDF/A-3.
- Ordinary PDF OCR uses Poppler text extraction then Tesseract German/English OCR (first ten pages); all fields remain candidate/review data and are saved in the browser until a new structured invoice is generated/validated.
- Original, generated artifacts, and DATEV files use private local storage or a private S3-compatible temp prefix and expiry metadata. SQL contains digests and processing metadata, not new document bytes. Backups dump PostgreSQL metadata only; temporary file objects are excluded.
- Authentication uses password hashing and HttpOnly/Secure production cookies. API applies tenant scoping, CORS allowlist, PostgreSQL-shared API/login/register rate limits in production (with HMACed IP keys), input/file size limits, response security headers, Stripe event dedupe, and hash-linked audit events. Production secrets come only from API environment or encrypted per-workspace SMTP settings.
- Backups are AES-256-GCM encrypted before off-site upload, checked after upload, and pruned by generation count. Restore requires a new empty PostgreSQL database and fails rather than overwriting existing objects.

## Run and verify

Local SQLite workflow: Node 24 and Java 21+, `npm ci`, `npm run setup:kosit`, `npm run setup:mustang`, `npm run setup:secrets`, start KoSIT (`npm run start:kosit`), start API (`npm run api`) and frontend (`npm run dev:web` or the legacy static server). Run `npm run test:unit`, `npm run test:kosit`, and `npm run build:web`.

Production-like containers: copy `.env.production.example` to `.env`, choose a unique `POSTGRES_PASSWORD`, then `docker compose up --build`. API waits for healthy KoSIT and PostgreSQL and applies migrations. Render uses the same API image and an internal managed PostgreSQL URL; use `DEPLOYMENT.md` for account secrets and smoke-check steps.

## Boundaries

KoSIT and Mustang validate technical syntax and rules only. They do not establish invoice truth, legal validity in a transaction, tax advice, or government certification. Peppol access point, API/EDI, ERP/email-import connectors and further integrations are separate future work. Users must retain their final originals/outputs in their own compliant document-management process.

# Phase 10 — Release readiness (updated 29 November 2026)

**Status: production deployment code and a local PostgreSQL/Docker verification run are complete; external account/service checks remain before a public customer launch.** The Render/S3/SMTP/Stripe account-backed behavior has not been tested and must not be treated as live-proven.

## Verified in this workspace

- `npm run test:unit`: **9 passed, 0 failed**. Includes API integration for two workspaces, registration/login/logout/session, profile/customer routes, invoice draft metadata, workspace isolation, duplicate invoice handling, Stripe event signature/replay dedupe, PDF generation, OCR candidate extraction, temporary expiry, and encrypted-backup authenticated round-trip; invoice workflow tests include KoSIT/Mustang when installed.
- `npm run test:kosit`: **passed**. Generated XRechnung UBL 2.1 was accepted by KoSIT XRechnung 3.0.2; the invalid missing-buyer-reference fixture was rejected.
- `npm run build:web`: **passed**. Optimized Next.js static build generated the dashboard and 10 independent legacy workflow routes.
- `npm audit`: **0 vulnerabilities** after applying compatible fixes to the development toolchain. Both API production-only dependencies and the final frontend container npm install also reported 0 vulnerabilities.
- Mustang test inside `npm run test:unit`: **passed** for ZUGFeRD PDF/A-3 package creation, embedded CII extraction, and Mustang validation.
- API integration database assertions verified that invoice draft bodies stay in the browser; SQL stores only draft status metadata, Stripe webhook duplicates are recorded once, and invoice artifact table remains empty in the metadata-only API path.
- Static checks (`node --check`) for backend and migration scripts passed after final changes.
- `docker compose up --build -d` **built all four images** and ran PostgreSQL 16, KoSIT, API and frontend. All containers reported healthy. API health reported PostgreSQL connected, KoSIT configured/running, Mustang configured; the frontend returned HTTP 200.
- A live API test from inside that Compose network registered/logged into a workspace, created a customer and draft, generated KoSIT-accepted XRechnung and Mustang-accepted ZUGFeRD PDF/A-3, received/validated both formats, and OCR-processed an image-only scanned PDF. OCR values stayed unvalidated candidates. PostgreSQL reported 3 invoice metadata records, 2 artifact metadata rows, **0 permanent artifact bytes**, and 5 temporary document rows; the audit chain verified and expired original downloads returned 410. The test tenant was deleted afterward.
- A synthetic SQLite-to-PostgreSQL migration drill preserved user/workspace/session/subscription/invoice/validation/SMTP ciphertext/audit metadata while omitting binary payloads, temporary files and temporary document metadata. Destination database was removed afterward.
- An actual PostgreSQL 16 custom-format dump was encrypted with AES-256-GCM, restored to a new empty database and verified. A second restore to the populated target was refused. The temporary restore database was removed afterward.
- After this readiness pass, the API Docker image rebuilt successfully; API, PostgreSQL and KoSIT containers reported healthy; `/healthz` returned 200; `/api/health` reported PostgreSQL connected, KoSIT running, and Mustang configured; the local frontend returned 200.
- The shared PostgreSQL rate-counter upsert was invoked from two separate API-container processes and returned counts 1 then 2 for one synthetic bucket. That row was deleted after the test.
- The multiple-instance startup guard was exercised with local SQLite and two declared instances; it exited with the expected PostgreSQL/shared-bucket requirement and its temporary test DB file was removed.
- A local MinIO temporary-object test did not complete: its disposable test container rejected the AES256 request because the container KMS could not be configured with a valid test key. The container was removed. No real S3 credentials exist here, so S3 upload/download/delete and cross-instance temporary file flow remain unverified.

## Implemented in this readiness pass

- Added versioned PostgreSQL schema migrations, startup migration lock, node-postgres pool, PostgreSQL production requirement, and local SQLite compatibility.
- Added a transactional SQLite-to-PostgreSQL metadata migration. It refuses populated destinations; preserves account, workspace, customer, invoice metadata, compact validation, SMTP ciphertext, delivery/export metadata and audit history; omits temporary paths and invoice/export/archive payload bytes.
- Replaced the hosted Render SQLite disk configuration with a private Render PostgreSQL 16 database and `DATABASE_URL`; pinned private DB networking; added Render backup secret slots, generated SMTP encryption key, health checks and proxy awareness.
- Added PostgreSQL-backed Docker Compose, PostgreSQL 16 client utilities in the API image, and PostgreSQL 16 custom-format backup plus authenticated, guarded restore to a separate empty database.
- Added S3-compatible endpoint options, encrypted off-site backup upload verification and generation pruning. No permanent invoice documents are included in database dumps because document files remain in temporary directories outside the database.
- Added optional shared S3-compatible temporary document storage with authenticated API reads, workspace checks at route level, SHA-256 verification, five-minute expiry cleanup and a required provider lifecycle backstop. API multi-instance startup is guarded by `API_INSTANCE_COUNT`, PostgreSQL and `TEMP_S3_BUCKET`.
- Moved production fixed-window rate counters to a shared PostgreSQL table. Client IPs are HMACed with a stable Render-generated key; the local SQLite development path retains in-memory counters.
- Hardened Stripe webhook signature parsing and made event application idempotent with a stored event ID; added expiry cleanup for old sessions and webhook IDs.
- Added editable local OCR review fields. Edits are retained in the current browser and stay marked unvalidated until structured data is generated and checked.
- Rewrote implementation, architecture, deployment and this readiness report to match the implemented production shape and remaining owner actions.

## Not verified / still required before a production launch

1. **Off-site backup provider:** local PostgreSQL dump/encrypt/restore and non-empty-target protection passed. No S3-compatible bucket or credentials exist here, so upload, object verification, deletion/retention and the actual remote restore path remain unverified.
2. **Render:** Blueprint and production networking are prepared, but have not been applied to the owner's Render account. Domain assignment, cross-domain secure-cookie flow, runtime resource limits, logs/alerts and deployment health must be checked there.
3. **Scanned PDF OCR:** an image-only generated test PDF passed inside the API container and produced unvalidated candidates. Representative real German invoices and OCR accuracy review still need owner-provided sample files; external files require normal privacy/permission handling.
4. **SMTP and Stripe:** configuration and safer webhook idempotency are implemented; no provider credentials/test mailbox/Stripe account are available, so no real sends, checkout, portal or signed provider lifecycle were exercised.
5. **Live UX/accessibility:** local frontend container returned HTTP 200 and the static build passes. Deployed-origin browser, responsive/accessibility and custom-domain CORS testing remain to be done.
6. **Horizontal API scaling:** shared PostgreSQL counters and optional shared temporary S3 objects are implemented, but the cross-instance path has not been tested against an actual S3 provider or two deployed Render instances. Keep one instance until the separate temporary bucket, lifecycle policy and cross-instance download/expiry smoke test pass.
7. **Legal records:** invoice bytes are intentionally not permanently retained in this product. Customers must download and preserve invoice records in their own compliant archive. This architecture is not a turnkey GoBD archive service.

## Production deployment checklist

- [ ] Push current source and create/sync Render Blueprint from `render.yaml`.
- [ ] Confirm all services are in Frankfurt and use the private DB connection string; DB `ipAllowList: []` blocks external access.
- [ ] Set a dedicated backup bucket, unique backup encryption password and least-privilege AWS credentials (or compatible provider endpoint); store recovery secrets outside Render.
- [ ] If scaling beyond one API instance, also set a separate temporary bucket with one-day expiration, configure `TEMP_S3_BUCKET`, then test cross-instance download and expiry before changing both `API_INSTANCE_COUNT` and Render's instance count.
- [ ] Preserve Render-generated `LEDGERLY_ENCRYPTION_KEY`; changing it breaks decryption of saved workspace SMTP passwords.
- [ ] Confirm exact frontend/API origins in `NEXT_PUBLIC_API_URL` and `WEB_ORIGINS`, then rebuild frontend and verify secure session cookie flow.
- [ ] Check `/healthz` and `/api/health` for database/KoSIT/Mustang readiness.
- [ ] Register two test workspaces, validate an incoming XML, generate a KoSIT-accepted XRechnung, verify downloads expire, and test tenant isolation.
- [x] Perform a local PostgreSQL custom dump, encrypted restore into a new empty DB, and non-empty-target refusal check.
- [ ] Configure S3 and verify uploaded generation, retention pruning, and remote restore path.
- [ ] Test scanned PDF OCR with representative invoices; all extracted fields remain review candidates.
- [ ] Configure workspace SMTP and Stripe test-mode values; test with controlled destinations and duplicate Stripe event delivery.
- [ ] Keep one API instance until S3 temporary storage and cross-instance download/expiry have been verified against the actual provider.

Exact environment variable/setup details and commands are in `DEPLOYMENT.md`. Owner credentials and access are required for Render, DNS, PostgreSQL service creation, S3, mail, and Stripe.

## Claims and boundaries

KoSIT and Mustang acceptance are technical results for their configured rulesets, not government certification, tax advice, or proof that invoice content is truthful. No claim of fully legally compliant record archiving is made because invoice bytes are not retained permanently by this application.

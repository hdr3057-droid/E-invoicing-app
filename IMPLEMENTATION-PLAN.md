# Ledgerly implementation and production-readiness status

## Completed product scope

1. **Independent UI/workflow pages:** Next.js static frontend and existing dashboard pages connect to an independently deployable Express API.
2. **Invoice model and outbound:** browser-held drafts generate XRechnung UBL, CII, professional PDF and ZUGFeRD/Factur-X PDF/A-3; KoSIT and Mustang outcomes gate delivery/export.
3. **Incoming processing:** UBL/CII and ZUGFeRD structured documents are parsed and validated. Ordinary PDFs use text extraction or Docker-provided OCR to generate editable review candidates, which remain explicitly unvalidated.
4. **Review, delivery and accounting:** findings and duplicate signals, temporary original/report downloads, workspace SMTP delivery, and DATEV EXTF export are available.
5. **Tenant/security foundation:** password hashing, cookie sessions, workspace-scoped data routes, request/file-size limits, CORS/security headers, audit hash chain and temporary-file expiry are implemented. Production rate counters are shared in PostgreSQL and client IPs are HMACed.
6. **Production persistence and deployment:** PostgreSQL 16 migrations and adapter, guarded SQLite metadata migration, Docker Compose, Render Blueprint, KoSIT/Mustang runtime, production health checks and PostgreSQL 16 dump/restore are implemented.
7. **Operations/documentation:** AES-GCM encrypted off-site snapshots, bounded retention, safe restore to a new empty database, optional shared S3-compatible temporary downloads, SMTP/Stripe setup and deployment steps documented.

## Current verification

- `npm run test:unit`: **9 passed, 0 failed** after fixing a customers-list promise handling bug detected by the API integration test. Covers registration/login/session, profile/customer, invoice metadata, workspace isolation, Stripe event replay handling, OCR candidate parsing, temporary expiry, PDF generation, encrypted backup authentication and invoice format modules.
- `npm run test:kosit`: **passed** after the final changes. KoSIT accepted generated XRechnung UBL and rejected the missing-buyer-reference fixture.
- `npm run build:web`: **passed** after the final changes.
- `npm audit`: **0 vulnerabilities** after applying compatible development-tool dependency updates.
- `docker compose up --build -d`: **built all four images and started PostgreSQL 16, KoSIT 1.6.3, API and frontend**. All services became healthy; `/healthz`, `/api/health` (PostgreSQL and KoSIT true; Mustang configured), and frontend HTTP 200 were checked.
- Container API exercise against PostgreSQL: XRechnung outbound/inbound, ZUGFeRD PDF/A-3 outbound/inbound, scanned-image PDF OCR review, two PostgreSQL migrations, audit-chain check, empty permanent artifact payloads, and expired temporary download 410 all passed. Temporary test workspace was deleted.
- SQLite-to-PostgreSQL migration was run against a synthetic legacy SQLite database and disposable PostgreSQL database: session expiry, invoice metadata, SMTP ciphertext and audit hashes preserved; artifact/archive/export payloads and temporary records excluded; destination dropped.
- Actual PostgreSQL 16 custom dump was AES-256-GCM encrypted and restored into a new empty database, verified, rejected a repeated restore into the non-empty database, then dropped.
- SMTP, Stripe provider calls, Render account/deployment and backup/temporary S3 operations remain untested because the required customer/provider credentials are not in this workspace. Docker-based tests used a local database and local validator, not Render.

## Remaining before public customer launch

1. Create a dedicated backup bucket, add its lifecycle policy, configure the backup identity/password, verify upload/retention and perform an encrypted remote restore drill. Local PostgreSQL dump, encryption and empty-target restore already passed.
2. Create a separate private temporary bucket with one-day object expiry and no Object Lock; test a cross-instance download and 410 expiry before scaling.
3. Deploy the Blueprint in the owner's Render workspace. Supply bucket credentials, confirm public frontend/API domains and exact CORS origins; retain the generated SMTP encryption and rate-limit HMAC keys.
4. Test OCR on representative German scans and tune candidate extraction against real formats. OCR output is not verified invoice data.
5. Configure SMTP and Stripe test-mode credentials, test message delivery, billing lifecycle and webhook delivery using controlled accounts.
6. Complete deployed browser/responsive/accessibility QA and operational alerts/log review.

## Product boundaries

- New invoice originals/generated documents and DATEV files use private local or optional private S3 temporary storage and expire; permanent copies remain the customer's responsibility. Browser drafts are stored locally in the browser. SQL holds metadata, not new invoice binaries.
- The SQLite-to-PostgreSQL tool does not copy temporary document paths or payload bytes. It preserves structured invoice metadata, accounts and audit history. Historic archive metadata is preserved without historic file bytes.
- Technical acceptance means acceptance by the configured KoSIT/Mustang rulesets; it is not a government certification or guarantee of legal/factual validity.
- Peppol access point, API/EDI, ERP connectors, and new integrations remain outside this readiness work.

# Historical QA evidence — hotel work, 2026-12-01

This package preserves historical local QA artifacts so the next chat can recover the work. It is **not deploy-ready**, is **not a current test certification**, and does not approve the archived product design.

Start with the [canonical backend handoff](https://github.com/freddiefernandezmaysonet-netizen/pin-go-backend/blob/lab/multiroom-from-production-fbdd6f6/HANDOFF.md). The accepted direction is one Pin&Go with the existing automation and guest journeys, with the differences required for independently reservable rooms. New work starts from the production-based backend laboratory; routine host or administrator intervention is not the target experience.

The [frontend archive](https://github.com/freddiefernandezmaysonet-netizen/pin-go-dashboard/tree/archive/hotel-work-2026-12-01) and its exact Git bundle preserve source history separately. Older HOTEL_ONLY screens and manual guest-stay association are historical prototypes, not the final architecture. Manual stay-proposal entry points were rejected and unmounted; keep them archived unless the user makes a new design decision.

## Package contents

The ZIP contains 95 source artifacts: 51 screenshots and 44 text, SQL, JSON or script files. It also includes this index, the publication review and the point-in-time Vercel check. The accompanying `qa-evidence-manifest.json` records every file, its original and archived SHA256, byte counts and any redaction. The manifest lives beside the ZIP to avoid a self-referential ZIP hash.

| Screenshot directory | PNG files |
| --- | ---: |
| `hotel-automation-correction-qa` | 6 |
| `hotel-commercial-visual` | 6 |
| `hotel-guest-register-browser` | 6 |
| `hotel-owner-final-screenshots` | 4 |
| `hotel-owner-reviewed-screenshots` | 4 |
| `hotel-owner-screenshots` | 4 |
| `hotel-register-dashboard-browser` | 8 |
| `hotel-register-regression-browser` | 8 |
| `hotel-screenshots` | 3 |
| `hotel-screenshots-final` | 2 |

Text evidence includes the historical release preflight gate and its tests, recorded release/authentication logs, top-level PostgreSQL laboratory helper scripts, the commercial UI test log, and the automation-correction logs. These are preserved for investigation, not rerun during this handoff.

## Reading the historical results

| Record | Result recorded in the historical log |
| --- | --- |
| `logs/pingo-commercial-ui-tests.log` | 36 tests passed, 0 failed |
| `logs/hotel-automation-correction-qa/interaction.log` | 26 tests passed, 0 failed |
| `logs/hotel-automation-correction-qa/browser.log` | Owner-route boundary PASS at widths 1280, 390 and 320, Spanish and English; manual proposal entry false; proposal/provider/external requests 0 |
| `historical/hotel-release-tests/freeze-and-fixtures.log` | 19 tests passed, 0 failed |
| `historical/hotel-release-tests/hotel-policy-routes.log` | 23 tests passed, 0 failed |
| `historical/hotel-release-tests/preserved-precheckin-receipts.log` | 7 tests passed, 0 failed; expected synthetic error cases appear in the log |
| `historical/hotel-release-tests/release-auth-step-0.log` | Migrations reported applied in the historical isolated local run; not production migration evidence |
| `historical/hotel-release-tests/release-auth-step-1.log` | 10 tests passed, 0 failed |
| `historical/hotel-release-tests/release-auth-step-2.log` | 88 tests passed, 0 failed |
| `historical/hotel-release-tests/release-auth-step-5.log` | 3 tests passed, 0 failed |

Zero-byte logs are retained as found and establish no result. These runs belong to different historical snapshots; do not total them into a current acceptance-test claim. Screenshots also include an intentional failure capture and intermediate revisions. None of this establishes current legal compliance, complete hotel automation, provider certification or hardware compatibility.

## Publication review and exclusions

The five local contact sheets were inspected one by one, and screenshot text was additionally checked with local OCR. Visible names and addresses are explicitly labeled as examples or tests. Original PNG bytes are preserved. Contact sheets and OCR working files are not published.

The source text was checked for live and test provider credentials, private keys, JWTs, signed provider URLs, authorization values and database connections. All 12 database URIs found used `127.0.0.1`. Public copies redact 17 local password literals and 12 URI passwords across 16 files. The original local files are unchanged. These redacted scripts are historical references and must be adapted deliberately before any future use.

Intentionally excluded:

- The entire `tmp/hotel-stripe-sandbox` directory, including CLI credentials, authentication state and provider signatures. Sanitized source-controlled evidence is preserved separately in Git.
- PostgreSQL data directories, `node_modules`, environment files and browser authentication state.
- The compiled `tmp/hotel-release-tests/server.mjs` artifact (3,622,273 bytes), and non-script files in `tmp/hotel-test-postgres`.
- Inspection contact sheets, temporary OCR text and package preparation scripts.

No files matching `/tmp/pingo-hotel-inventory-*` were present when this package was prepared; none were fabricated or substituted.

## Archive deployment check

`verification/frontend-no-deployment.json` records a read-only Vercel query for the exact frontend project and `archive/hotel-work-2026-12-01` branch. It returned **zero deployments** on 2026-12-01. The frontend archive contains branch-specific `git.deploymentEnabled: false`; existing workflow push filters do not match the archive branch. This is preservation evidence, not an authorization to deploy.

## Integrity and safe use

Verify the ZIP SHA256 against `qa-evidence-manifest.json` before extracting. All ZIP member paths are relative and remain within the extraction directory. Each extracted file can be verified against its `archived_sha256`; a differing `original_sha256` is explained by the recorded redactions. `REVIEW.json` records the review scope and its limitations.

Read the canonical handoff before making changes. Do not execute archived scripts, migration commands or historical release instructions merely because they are present in this package. No application tests, migrations, deployments or infrastructure changes were performed to produce this backup.

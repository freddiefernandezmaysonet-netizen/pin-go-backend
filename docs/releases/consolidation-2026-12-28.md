# Release consolidation preview (2026-12-28)

**Review only: do not deploy or merge into main from this preview.** Main is tracked by seven Railway services; a merge can start their deployments automatically. Retain current production pins until each affected service is validated and a deployment is separately authorized. No rate replay, Full Sync, schema modification, or change to certified Channex transport belongs to this preview.

## Verified production baseline

| Service or group | Verified source |
| --- | --- |
| API (manual payment/discount, calendar) | 62aea88539725862f246fd64f160573eaf96b156 |
| Low Occupancy | 5ebd46064d2744bee3424abb21d8bd2a84377d49 |
| Tuya automation only | 87c2479d2793ee2e7727bc45c21fbed1ed6d6cb4 |
| Reservations worker | 5b0658a71b201e1dcd476fc9838fc3f9f1bee89f |
| Message retry worker | bec391c4f77365cb9ebde81644e5b4780c78935a |
| Channex global feed and webhook recovery | 297e3b3669340d9bf2adb790cabb39ac13ebba96 |
| Channex ARI dispatcher | 3e2d2cf94ddc816c991789a4efd9bac188785b41 |
| Main (device health, NFC/PMS watchdog, demo follow-up, review invitations, Pin AI Channex, stay-time recovery) | da4df14b9fa0c1cf3e692ef18b03b100058abdbf |
| Dashboard (separate repository, production ready) | aaf0295ad49280e2b1e5c1dea2cd681c1a12a662 |

This preview starts from the deployed pricing revision, retains newer API and schema, restores the exact Tuya-only entry, and takes the arrival and access changes from the active reservation/retry workers. Main-side cleaning and TTLock/Pin AI contract files already match byte-for-byte. Older reservation/worker branches must not replace newer manual discount and eligibility scopes, date-only calendar conflict protection, organization-admin isolation, durable Resend account evidence or Vrbo recipient policy. The certified ARI mapping, outbox, dispatcher, completion policy and pricing engine retain the deployed blobs. Historical branch-specific CI exemptions and scripts are deliberately left on their original branches instead of changing Channex or commercial certification workflows; they are not a claim of equivalent certification for a consolidated release. Other separately pinned pilot and one-off services are outside this preview.

## Local evidence

- 163 unit/contract checks (24-hour pre-check-in, distinct 2-hour ready state, guest access, administrator/recipient isolation, pricing, manual discount, TTLock and Pin AI contracts).
- 2 isolated PostgreSQL occupancy dispatcher suites, including terminal rejection with no duplicate replay.
- 65 isolated PostgreSQL manual reservation payment checks with synthetic payment provider.
- 16 isolated cleaning reassignment checks.
- 14 ESM entry-point bundles resolved.
- Additional scheduler assertion: Tuya does not import, schedule or invoke the occupancy producer. The occupancy-only CI workflow watches and runs the independent worker/scheduler tests.
- No real payment, email, lock actuation or outbound rate send.

## Before a merge

Review complete GitHub diff and CI on the isolated branch. Reconcile required check scopes without weakening certified transport tests. Validate main-tracking workers and each pinned service against their deployed configuration and dependencies; review webhook recovery and pilot pins separately. Do not repin all workers at once. Monitor the first natural post-cutover occupancy event by exact queue-to-delivery receipt. Dashboard main is an ancestor of its current production revision; its consolidation requires a separate deployment decision.

### First GitHub run

55 of 75 workflows passed. Nine workflows reached the same outdated first-send test fixture (five hours used as a not-due interval under the former four-hour policy); it now rejects 24 hours plus one millisecond and tests both SMS and email exactly at 24 hours and at five hours. All 27 adapter tests and the 124 E7 checks passed locally. The document's trailing whitespace was also removed. Existing scope guards remain intact: broad historical change allowlists and schema boundaries may still block this combined PR, even if runtime checks pass.

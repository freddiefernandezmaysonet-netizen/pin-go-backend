# Managed hotels: production release preparation

## Reviewed release scope

The current production backend is pinned to commit `06c89bfa639e3763ac7d82aecec064ae903985e1` on `release/cleaning-538-on-production-8e2e9274`. The original hotel PR #539 was based on a different `main` tree. Its tree must not replace the current production release directly.

[Release PR #540](https://github.com/freddiefernandezmaysonet-netizen/pin-go-backend/pull/540) applies the reviewed hotel delta on top of that production commit. Its product snapshot is `7c686f424375926e46ecb23e8e7b813c1554a6ad`, tree `96b33e9218ab560d3fa5226429963f3fb994b68b`. Later commits in this draft add only explicit release verification and documentation; they do not extend the product scope.

The product snapshot changes exactly 45 reviewed paths. All 2,159 production files outside that delta retain the same blobs and modes. Forty-four changed files match the original reviewed hotel candidate; the combined Prisma schema retains the production delivery-receipt and provider-account-binding additions. All 107 tracked files in the production migration directory remain unchanged; only the two hotel migrations are added.

This release provides staff preparation, room categories and physical rooms, explicit owner invitation management, and a read-only owner workspace. It does not activate hotel guest operations, distribution mappings, locks, or the SK-AD390 dispenser. No real customer invitation is required to publish this preparation surface.

## Observed deployment context

| Surface | Observed state |
| --- | --- |
| Railway project | `ebd61f2e-fffc-4673-a89e-7ee4e6b84348` / Pin&Go Deploy |
| Railway environment | `1443193f-1c65-4f39-ab00-47dfa1db4145` / production |
| API service | `75c57d28-e6b5-486b-ace7-c0e8d023be80` / pin-go-backend |
| Production database service | `a7ad7773-aec6-44a0-b078-0380ec3876ce` / Postgres |
| API deployment | `d578ed27-5e94-44af-b945-c7076b15d400`, SUCCESS, one running replica |
| API domain | `api.pin-ngo.com` |
| API source | Production commit `06c89bfa...`, explicitly pinned |
| API build | `npm install && npx prisma generate` |
| API predeploy | `npx prisma generate && npx prisma migrate deploy --schema ./prisma` |
| API start | `npx tsx src/server.ts` |
| Vercel project | `prj_ap8cnWeYnTEhDonj4lPTRSulo3v5` / pin-go-dashboard |
| Vercel team | `team_6Gv3BN3hjsSbP2c9vFKoJPlV` |
| Current dashboard deployment | `dpl_51Dxz3PyQw652nv6prNHMqFqzDr4`, READY |
| Current dashboard source | `main`, `8ff7262f6a6887e962af66d5d0c76fe7630a8ee3` |
| Matching dashboard candidate | [PR #259](https://github.com/freddiefernandezmaysonet-netizen/pin-go-dashboard/pull/259), `717a682358afe86f0518af5aee49fb90762fd3d2` |

These observations were made during the 2026-11-30 review. Refresh the deployed commits, pending changes and PR heads immediately before release. A changed production base requires a new comparison, not an automatic update of the reviewed hashes.

The dashboard project also serves `pin-ngo.com`, `www.pin-ngo.com` and `remansodepaz.pin-ngo.com`. A normal preview build still rewrites `/backend` to the production API, and invitation links target `app.pin-ngo.com`. Its name or a preview environment variable does not make it an isolated acceptance environment. The hotel feature branch remains excluded from automatic Vercel deployments.

## Evidence already completed

- 23 hotel policy and route tests, 19 Channex freeze/Stripe/TTLock fixture tests, and seven delivery-receipt tests passed on the production-based product tree.
- Hotel and message-delivery focused typechecks, Prisma validation/generation, API bundling, and whitespace checks passed.
- A new local PostgreSQL 16.16 cluster was initialized from all eight Prisma schema files of the exact production commit. Only the two hotel SQL migrations were applied, and the full schema diff against the candidate was empty.
- All 32 existing PostgreSQL hotel tests passed, with no skips. A synthetic delivery-receipt row, its 16 columns and five indexes remained unchanged through migration and testing.
- The original feature PR's 68 passing workflows belong to its original tree. They must not be represented as certification of this release tree. See the checks on #540 for release-specific evidence.

The local database reproduced the Prisma datamodel, not production data or external SQL objects excluded by `prisma.config.ts`. Three pre-existing branding type errors remain outside the focused typechecks. The observed production build does not run the global TypeScript checker; that observation does not resolve those errors.

## Migration evidence and read-only gate

The last successful API predeploy log, at `2026-11-29T23:11:07Z`, reported 106 migrations and no pending migration. This is historical evidence. The current production migration ledger and hotel catalog objects have not been collected for this release.

The reviewed migration sequence is:

1. `20261130140000_managed_hotel_setup` — SHA256 `618908b8535d07d2d03670f0665c93372a51ee40c98dbdf98a91c06ea1f052ba`.
2. `20261130160000_hotel_owner_access` — SHA256 `b18f6742a85591c0bfc0602b1dbe0d1b9e6d2ab25ffdb3b548df248b9fbb3d6b`.

Use the reviewed collector and offline checker in `scripts/hotel-release-preflight/`. The collector opens a consistent, read-only transaction and reads only migration metadata and system catalogs. The checker has no database connection and does not apply migrations. Its README provides exact commands and explains how the operator must independently establish the database context.

The required preflight result is `READY_FOR_HOTEL_MIGRATIONS`: all 106 historical migrations present with the reviewed checksums, only the two hotel migrations pending, no unexplained failure or partial hotel schema. After applying migrations, a fresh collection must produce `READY_FOR_HOTEL_BACKEND`. A snapshot from a local database does not prove the state of production. The offline snapshot does not authenticate its origin and expires after ten minutes.

Prisma `migrate deploy` applies all pending migrations. It is not a full schema-drift detector. Do not use `db push`, `migrate reset`, `migrate dev` or unreviewed `migrate resolve` changes as a substitute for resolving a preflight discrepancy. Keep the complete `prisma` directory and the existing external-auth-table exclusions.

## Coordinated publication and acceptance

1. Verify the deployed base, exact candidate, release checks and independently bound database context. Collect the fresh preflight evidence described above.
2. Execute the approved migration sequence using the existing deployment process. The new backend must not start serving owners before both migrations and required catalog objects are confirmed. The read-only checker is currently an operator artifact; this draft does not change the live Railway predeploy command.
3. Publish the production-preserving API candidate. Confirm terminal deployment success and exercise controlled property-owner login, MFA where applicable and `/auth/me`. `/ready` only runs `SELECT 1`; it cannot prove hotel or invitation schema readiness.
4. Publish the matching dashboard only after the API is ready. Treat a merge to its production branch as potentially publishing immediately, since the observed production deployments were sourced from `main`.
5. With explicitly designated controlled accounts, verify staff preparation/save/structural submission, a single-use owner invitation with owner-chosen credentials, hotel-only entry, mixed property/hotel entry, and cross-organization denial. Existing property and cleaner navigation must retain their behavior. Recheck the shared public domains.

Real invitations, email delivery, live guest operations and dispenser tests are separate actions. Local and CI tests use synthetic data. No production migration, account creation, invitation, merge, deployment or configuration update was executed during this release-preparation review.

## Reversal

The two migrations are additive. If code rollback becomes necessary, keep the expanded schema and migration history; do not drop hotel tables or delete newly collected hotel data. The observed previous API deployment and dashboard deployment identify the starting rollback versions, subject to a fresh platform-state check.

The old API lacks hotel endpoints and the hotel workspace hint, and its invitation acceptance does not enforce the new hotel-contact checks. Rollback therefore requires coordinated API/panel handling and review of any controlled pilot invitations. It is not a seamless continuation for already invited hotel owners. Complete the controlled acceptance before issuing customer invitations.

## References

- [Current production API deployment](https://railway.com/project/ebd61f2e-fffc-4673-a89e-7ee4e6b84348/service/75c57d28-e6b5-486b-ace7-c0e8d023be80?environmentId=1443193f-1c65-4f39-ab00-47dfa1db4145)
- [Current dashboard deployment](https://vercel.com/freddiefernandezmaysonet-netizens-projects/pin-go-dashboard/51Dxz3PyQw652nv6prNHMqFqzDr4)
- [Prisma v6 production migration behavior](https://www.prisma.io/docs/orm/v6/prisma-migrate/workflows/development-and-production)
- [Railway predeploy behavior](https://docs.railway.com/deployments/pre-deploy-command)

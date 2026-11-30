# Hotel release: migration ledger and schema gate

This is a separate operator tool for one reviewed product snapshot. It does not change backend startup, run migrations, contact Railway, load environment files, send invitations, or authorize a deployment. The Node program is offline: it reads Git objects, local schema files and a supplied metadata snapshot.

## Pinned product

| Item | Value |
| --- | --- |
| Production base | `06c89bfa639e3763ac7d82aecec064ae903985e1` |
| Reviewed hotel product commit | `7c686f424375926e46ecb23e8e7b813c1554a6ad` |
| Reviewed product tree | `96b33e9218ab560d3fa5226429963f3fb994b68b` |
| Historical SQL files retained | 106, with exact SHA256 checksums |
| New SQL files allowed | `20261130140000_managed_hotel_setup`, then `20261130160000_hotel_owner_access` |

The three production message-delivery migrations are historical entries and must remain present: receipt capture, account binding and receipt processing. Their filenames and checksums are included in `manifest.json`.

The manifest is derived from the pinned Git objects, not from the current working tree or a database's reported checksums. `check` also verifies that the actual local checkout descends from the reviewed product and that its committed and on-disk migrations, eight Prisma schema files, provider lock and Prisma configuration still match that snapshot. Release documentation and gate files may be added without a self-referential checksum.

## What the gate proves

Before migration, it requires all 106 production migrations completed with the reviewed checksums, with only the two hotel migrations pending. Unknown ledger entries, changed checksums, duplicate successful applications, missing production history and unfinished/failed attempts block the gate. A historical rolled-back attempt is tolerated only when the same migration also has one successful application with the same reviewed checksum. A pending hotel retry after a rollback requires review.

It rejects a partial hotel sequence and hotel catalog objects left behind without completed ledger entries. Once both hotel migrations are recorded, it checks all four hotel tables, 44 scoped columns, both enums, nine foreign keys and 15 indexes. The composite invitation foreign key must include the organization as well as the hotel; constraints must be validated and indexes valid and ready. The three existing dependency tables must also be present.

This is a scoped release check, not a full database drift audit, proof of the physical dispenser, or an end-to-end login test. It does not read guests, contacts, passwords, invitations, reservations or provider credentials. It never exports migration error logs.

## Collect a fresh read-only snapshot

First verify the exact Railway project, production environment, database service and connection context independently. An offline metadata file cannot prove which environment supplied it. Use an existing approved read-only database connection, selected through the operator's secure libpq configuration/environment. Do not place a database URL or password in command arguments or paste credentials into logs.

Set paths to the reviewed checkout and this gate directory:

```sh
HOTEL_RELEASE_REPO=/absolute/path/to/reviewed/backend
HOTEL_GATE_DIR=/absolute/path/to/hotel-release-preflight
```

With the database context already verified, collect the metadata:

```sh
psql -X -q -A -t -v ON_ERROR_STOP=1 --file "$HOTEL_GATE_DIR/collect-read-only.sql" > "$HOTEL_GATE_DIR/production-before.json"
```

The SQL opens a `REPEATABLE READ READ ONLY` transaction and reads only `_prisma_migrations` and system catalogs. It uses local statement and lock timeouts. It contains no DDL, DML, seed, extension changes or migration-resolution commands. Run it through `psql` with the flags shown so the output is one JSON value and SQL errors stop the command.

Do not treat an empty, failed, manually edited or locally simulated capture as production evidence.

## Before migration

```sh
node "$HOTEL_GATE_DIR/gate.mjs" check --repo "$HOTEL_RELEASE_REPO" --snapshot "$HOTEL_GATE_DIR/production-before.json" --expect pending
```

Required result: `READY_FOR_HOTEL_MIGRATIONS`, `mayRunSeparateHotelMigrationStep: true`, and `mayStartHotelBackend: false`. Exit code 1 or any `BLOCKED` result stops the release. A capture older than ten minutes is rejected; capture again if needed rather than editing its timestamp.

The gate does not apply the migrations. The future, separately authorized application step may use the existing Railway predeploy command `npx prisma generate && npx prisma migrate deploy --schema ./prisma`, after confirming that its source commit is the same reviewed release. Do not use the repository's `prisma:migrate` script for production; it invokes `migrate dev`.

Coordinate the release so another deployment cannot add migrations between the snapshot and application. The read-only snapshot is consistent at capture time; it does not reserve or lock the future release.

## After migration, before admitting the hotel flow

Collect a new snapshot to a distinct file using the same read-only SQL and verified database context:

```sh
psql -X -q -A -t -v ON_ERROR_STOP=1 --file "$HOTEL_GATE_DIR/collect-read-only.sql" > "$HOTEL_GATE_DIR/production-after.json"
node "$HOTEL_GATE_DIR/gate.mjs" check --repo "$HOTEL_RELEASE_REPO" --snapshot "$HOTEL_GATE_DIR/production-after.json" --expect applied
```

Required result: `READY_FOR_HOTEL_BACKEND`, no pending hotel migrations, `mayStartHotelBackend: true`, and no issues. `/ready` alone is insufficient because its current query is only `SELECT 1`.

After this check, finish coordinated backend/panel validation using a controlled property account and a controlled hotel account. Real customer invitations are a separate action. The current Railway predeploy already migrates before starting the new process; this offline gate does not automatically pause that platform between its predeploy and start stages. If that boundary must be enforced mechanically, use a separately reviewed release step rather than assuming this offline report intercepts startup.

## Rollback boundary

Keep the expanded schema and migration records when reverting application code; do not drop the hotel tables or remove ledger entries. The nullable invitation field and dedicated tables permit the older backend's existing queries to continue. Returning to the old API/panel removes the hotel navigation/endpoints and the newer invitation-contact checks, so it is not a transparent experience for already invited hotel owners. Complete the controlled pilot before customer rollout and review pending pilot invitations if a rollback is needed.

## Reproduce offline checks

```sh
node "$HOTEL_GATE_DIR/gate.mjs" manifest --repo "$HOTEL_RELEASE_REPO" > "$HOTEL_GATE_DIR/manifest.json"
HOTEL_GATE_REPOSITORY="$HOTEL_RELEASE_REPO" node --test "$HOTEL_GATE_DIR/gate.test.mjs"
```

The ten focused tests cover the real pinned migration set, expected pending state, missing/unexpected history, checksum differences, failures, resolved retries, partial application, postflight schema readiness, tenant foreign-key scope and stale/non-read-only captures. They do not contact a database.

The SQL collector was additionally verified against the already-existing isolated local PostgreSQL catalog in a read-only transaction. That verification used a synthetic ledger CTE and real migrated hotel catalog objects: seven table entries including dependencies, 44 columns, nine foreign keys and 15 indexes. It performed no DDL and is not production ledger evidence.

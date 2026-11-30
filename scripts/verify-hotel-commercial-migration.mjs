import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PrismaClient } from '@prisma/client';

const BASELINE = '4b854ff0fd0af0e0e9f6eb1d8a1e391ef4714ecc';
const COMMERCIAL = '8f118c6db368e213d8bbd4c9d3ffd39378695e60';
const COMMERCIAL_PRISMA_TREE = 'b22c4893303159628585f90508d53f484e488d31';
const MIGRATION_ROOT = 'prisma/migrations';
const COMMERCIAL_MIGRATION = `${MIGRATION_ROOT}/20261130180000_hotel_commercial_offers/migration.sql`;
const MIGRATION_FILE = /^prisma\/migrations\/(\d{14}_[a-z0-9_]+)\/migration\.sql$/;
const LOCK_FILE = `${MIGRATION_ROOT}/migration_lock.toml`;

/** A later schema may append migrations; it may not rewrite the reviewed history.
 * This is a local test-plan check, not a production approval or scope exception. */
export function additiveMigrationSuffix(reviewed, current) {
  assert.ok(reviewed instanceof Map && current instanceof Map, 'Migration manifests must be maps of raw file bytes.');
  assert.ok(reviewed.has(COMMERCIAL_MIGRATION) && reviewed.has(LOCK_FILE), 'Missing the reviewed commercial checkpoint.');
  for (const [path, bytes] of reviewed) {
    assert.ok(path === LOCK_FILE || MIGRATION_FILE.test(path), 'Unexpected reviewed migration path: ' + path);
    assert.ok(Buffer.isBuffer(bytes) && Buffer.isBuffer(current.get(path)), 'Reviewed migration is missing: ' + path);
    assert.ok(bytes.equals(current.get(path)), 'Reviewed migration bytes changed: ' + path);
    if (path !== LOCK_FILE) assert.ok(path <= COMMERCIAL_MIGRATION, 'Reviewed history extends beyond its commercial checkpoint.');
  }
  const suffix = [];
  for (const [path, bytes] of current) {
    assert.ok(Buffer.isBuffer(bytes), 'Migration bytes are required: ' + path);
    if (reviewed.has(path)) continue;
    assert.ok(MIGRATION_FILE.test(path), 'Unexpected new migration path: ' + path);
    assert.ok(path > COMMERCIAL_MIGRATION, 'A new migration must follow the reviewed commercial checkpoint: ' + path);
    assert.ok(bytes.length > 0, 'New migration must not be empty: ' + path);
    suffix.push(path);
  }
  return suffix.sort();
}

function git(...args) { return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }); }
function gitBytes(...args) { return execFileSync('git', args, { maxBuffer: 64 * 1024 * 1024 }); }
function prisma(...args) { execFileSync('./node_modules/.bin/prisma', args, { stdio: 'inherit' }); }
async function readCurrentMigrations() {
  const files = new Map();
  for (const entry of await readdir(MIGRATION_ROOT, { withFileTypes: true })) {
    const path = `${MIGRATION_ROOT}/${entry.name}`;
    if (entry.name === 'migration_lock.toml' && entry.isFile()) {
      files.set(path, await readFile(path));
      continue;
    }
    assert.ok(entry.isDirectory() && /^\d{14}_[a-z0-9_]+$/.test(entry.name), 'Unexpected migration entry or symlink: ' + path);
    const contents = await readdir(path, { withFileTypes: true });
    assert.ok(contents.length === 1 && contents[0].name === 'migration.sql' && contents[0].isFile(), 'Each migration must contain one regular migration.sql: ' + path);
    files.set(`${path}/migration.sql`, await readFile(`${path}/migration.sql`));
  }
  return files;
}
async function copyReviewedSchema(commit, directory) {
  const files = git('ls-tree', '-r', '--name-only', commit, 'prisma').trim().split('\n').filter(file => /^prisma\/[^/]+\.prisma$/.test(file));
  assert.equal(files.length, 8, 'The reviewed checkpoint has eight Prisma schema files.');
  await mkdir(directory, { recursive: true });
  for (const file of files) await writeFile(join(directory, file.slice('prisma/'.length)), gitBytes('show', `${commit}:${file}`));
  return files.length;
}

async function main() {
  // This is an upgrade test for a disposable database, not a deployment command.
  const url = process.env.HOTEL_COMMERCIAL_TEST_DATABASE_URL;
  assert.ok(url, 'HOTEL_COMMERCIAL_TEST_DATABASE_URL is required.');
  const parsed = new URL(url);
  assert.ok(['postgres:', 'postgresql:'].includes(parsed.protocol));
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname));
  assert.equal(parsed.pathname, '/pingo_hotel_setup_test');
  assert.equal(process.env.DATABASE_URL, url, 'Both test database variables must identify the same disposable database.');
  git('merge-base', '--is-ancestor', BASELINE, 'HEAD');
  git('merge-base', '--is-ancestor', COMMERCIAL, 'HEAD');
  assert.equal(git('rev-parse', `${COMMERCIAL}:prisma`).trim(), COMMERCIAL_PRISMA_TREE, 'Unexpected reviewed commercial schema/history tree.');
  const reviewedPaths = git('ls-tree', '-r', '--name-only', COMMERCIAL, MIGRATION_ROOT).trim().split('\n');
  const reviewedMigrations = new Map(reviewedPaths.map(path => [path, gitBytes('show', `${COMMERCIAL}:${path}`)]));
  const suffix = additiveMigrationSuffix(reviewedMigrations, await readCurrentMigrations());

  const workspace = await mkdtemp(join(tmpdir(), 'pingo-commercial-upgrade-'));
  const baselineSchema = join(workspace, 'baseline', 'prisma');
  const commercialSchema = join(workspace, 'commercial', 'prisma');
  const db = new PrismaClient({ datasources: { db: { url } } });
  try {
    const tables = await db.$queryRawUnsafe("SELECT tablename FROM pg_tables WHERE schemaname='public'");
    assert.equal(tables.length, 0, 'Use a fresh empty test database; this script never resets an existing database.');
    const schemaFiles = await copyReviewedSchema(BASELINE, baselineSchema);
    await copyReviewedSchema(COMMERCIAL, commercialSchema);
    prisma('db', 'push', '--schema', baselineSchema, '--skip-generate');

    // Keep the same billing and delivery sentinels through BOTH checkpoints.
    await db.$executeRawUnsafe(`INSERT INTO "Organization" (id,name,"stripeCustomerId","updatedAt") VALUES ('commercial-upgrade-org','Synthetic upgrade sentinel','cus_synthetic_upgrade',CURRENT_TIMESTAMP)`);
    await db.$executeRawUnsafe(`INSERT INTO "Subscription" (id,"organizationId","stripeCustomerId","stripeSubscriptionId",status,"entitledLocks","entitledSmartProperties","createdAt","updatedAt") VALUES ('commercial-upgrade-sub','commercial-upgrade-org','cus_synthetic_upgrade','sub_synthetic_upgrade','ACTIVE',7,3,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`);
    await db.$executeRawUnsafe(`INSERT INTO "MessageDeliveryReceipt" (id,provider,"accountKey","eventKey",fingerprint,"providerMessageId","deliveryStatus","eventAt","receivedAt","lastOutcome",attempts) VALUES ('commercial-upgrade-receipt','synthetic','synthetic','synthetic','synthetic','synthetic','DELIVERED',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,'processed',2)`);
    async function snapshot() {
      return {
        organization: await db.$queryRawUnsafe(`SELECT row_to_json(o)::text AS snapshot FROM "Organization" o WHERE id='commercial-upgrade-org'`),
        subscription: await db.$queryRawUnsafe(`SELECT row_to_json(s)::text AS snapshot FROM "Subscription" s WHERE id='commercial-upgrade-sub'`),
        receipt: await db.$queryRawUnsafe(`SELECT row_to_json(r)::text AS snapshot FROM "MessageDeliveryReceipt" r WHERE id='commercial-upgrade-receipt'`),
        legacyColumns: await db.$queryRawUnsafe(`SELECT table_name,column_name,data_type,udt_name,is_nullable,column_default FROM information_schema.columns WHERE table_schema='public' AND table_name IN ('Subscription','Organization','MessageDeliveryReceipt') ORDER BY table_name,ordinal_position`),
        legacyIndexes: await db.$queryRawUnsafe(`SELECT tablename,indexname,indexdef FROM pg_indexes WHERE schemaname='public' AND tablename IN ('Subscription','Organization','MessageDeliveryReceipt') ORDER BY tablename,indexname`),
      };
    }
    const before = await snapshot();
    prisma('db', 'execute', '--schema', 'prisma', '--file', COMMERCIAL_MIGRATION);
    // The original migration is proved against its immutable commercial schema,
    // independently of any later feature tables in the candidate.
    prisma('migrate', 'diff', '--from-schema-datasource', 'prisma', '--to-schema-datamodel', commercialSchema, '--exit-code');
    assert.deepEqual(await snapshot(), before, 'Commercial migration changed legacy billing or delivery evidence.');

    for (const migration of suffix) prisma('db', 'execute', '--schema', 'prisma', '--file', migration);
    prisma('migrate', 'diff', '--from-schema-datasource', 'prisma', '--to-schema-datamodel', 'prisma', '--exit-code');
    assert.deepEqual(await snapshot(), before, 'Later migrations changed legacy billing or delivery evidence.');
    await db.$executeRawUnsafe(`DELETE FROM "MessageDeliveryReceipt" WHERE id='commercial-upgrade-receipt'`);
    await db.$executeRawUnsafe(`DELETE FROM "Subscription" WHERE id='commercial-upgrade-sub'`);
    await db.$executeRawUnsafe(`DELETE FROM "Organization" WHERE id='commercial-upgrade-org'`);
    console.log(JSON.stringify({ result: 'PASS', baseline: BASELINE, commercialCheckpoint: COMMERCIAL, schemaFiles,
      migration: COMMERCIAL_MIGRATION, commercialSchemaDiff: 'empty', additiveSuffix: suffix, fullSchemaDiff: 'empty',
      legacyBilling: 'unchanged through both checkpoints', receiptEvidence: 'unchanged through both checkpoints' }));
  } finally {
    await db.$disconnect();
    await rm(workspace, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  assert.equal(process.argv.length, 2, 'This verifier accepts no bypass or checkpoint-update arguments.');
  await main();
}

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '@prisma/client';

// This is an upgrade test for a disposable database, not a deployment command.
const url = process.env.HOTEL_COMMERCIAL_TEST_DATABASE_URL;
assert.ok(url, 'HOTEL_COMMERCIAL_TEST_DATABASE_URL is required.');
const parsed = new URL(url);
assert.ok(['postgres:', 'postgresql:'].includes(parsed.protocol));
assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname));
assert.equal(parsed.pathname, '/pingo_hotel_setup_test');
assert.equal(process.env.DATABASE_URL, url, 'Both test database variables must identify the same disposable database.');

const baseline = '4b854ff0fd0af0e0e9f6eb1d8a1e391ef4714ecc';
const migration = 'prisma/migrations/20261130180000_hotel_commercial_offers/migration.sql';
const workspace = await mkdtemp(join(tmpdir(), 'pingo-commercial-upgrade-'));
const schema = join(workspace, 'prisma');
const db = new PrismaClient({ datasources: { db: { url } } });
function git(...args) { return execFileSync('git', args, { encoding: 'utf8' }); }
function prisma(...args) { execFileSync('./node_modules/.bin/prisma', args, { stdio: 'inherit' }); }

try {
  const tables = await db.$queryRawUnsafe("SELECT tablename FROM pg_tables WHERE schemaname='public'");
  assert.equal(tables.length, 0, 'Use a fresh empty test database; this script never resets an existing database.');
  git('merge-base', '--is-ancestor', baseline, 'HEAD');
  const files = git('ls-tree', '-r', '--name-only', baseline, 'prisma').trim().split('\n').filter(file => /^prisma\/[^/]+\.prisma$/.test(file));
  assert.equal(files.length, 8, 'The reviewed baseline has eight Prisma schema files.');
  await mkdir(schema, { recursive: true });
  for (const file of files) await writeFile(join(workspace, file), git('show', `${baseline}:${file}`));
  prisma('db', 'push', '--schema', schema, '--skip-generate');

  // Existing organization billing and delivery evidence must survive unchanged.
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
  prisma('db', 'execute', '--schema', 'prisma', '--file', migration);
  prisma('migrate', 'diff', '--from-schema-datasource', 'prisma', '--to-schema-datamodel', 'prisma', '--exit-code');
  assert.deepEqual(await snapshot(), before);
  await db.$executeRawUnsafe(`DELETE FROM "MessageDeliveryReceipt" WHERE id='commercial-upgrade-receipt'`);
  await db.$executeRawUnsafe(`DELETE FROM "Subscription" WHERE id='commercial-upgrade-sub'`);
  await db.$executeRawUnsafe(`DELETE FROM "Organization" WHERE id='commercial-upgrade-org'`);
  console.log(JSON.stringify({ result: 'PASS', baseline, schemaFiles: files.length, migration, fullSchemaDiff: 'empty', legacyBilling: 'unchanged', receiptEvidence: 'unchanged' }));
} finally {
  await db.$disconnect();
  await rm(workspace, { recursive: true, force: true });
}

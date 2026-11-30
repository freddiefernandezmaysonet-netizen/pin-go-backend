import test from 'node:test';
import assert from 'node:assert/strict';
import { buildManifest, verifyCheckout, evaluate, HOTEL_SCHEMA, HOTEL, TARGET, TARGET_TREE } from './gate.mjs';

const repo = process.env.HOTEL_GATE_REPOSITORY || process.cwd();
const manifest = buildManifest(repo);
const now = Date.parse('2026-11-30T18:00:00Z');
const done = row => ({ name: row.name, checksum: row.checksum, finishedAt: '2026-11-29T23:11:07Z', rolledBackAt: null });
const pendingSnapshot = () => ({
  formatVersion: 1, capturedAt: new Date(now).toISOString(), transactionReadOnly: true, transactionIsolation: 'repeatable read',
  ledger: manifest.migrations.filter(row => row.kind === 'historical').map(done),
  tables: ['Organization', 'DashboardUser', 'OrganizationInvitation'].map(name => ({ name, kind: 'r' })),
  columns: [], enums: [], foreignKeys: [], indexes: [],
});
const appliedSnapshot = () => {
  const snapshot = pendingSnapshot();
  snapshot.ledger.push(...manifest.migrations.filter(row => row.kind === 'hotel').map(done));
  snapshot.tables.push(...['HotelSetup', 'HotelSetupCategory', 'HotelSetupRoom', 'HotelSetupActivity'].map(name => ({ name, kind: 'r' })));
  snapshot.columns = Object.entries(HOTEL_SCHEMA.columns).flatMap(([table, fields]) => Object.entries(fields).map(([name, [type, nullable, maxLength = null, precision = null]]) => ({ table, name, type, nullable, maxLength, precision })));
  snapshot.enums = Object.entries(HOTEL_SCHEMA.enums).map(([name, labels]) => ({ name, labels: [...labels] }));
  snapshot.foreignKeys = structuredClone(HOTEL_SCHEMA.foreignKeys);
  snapshot.indexes = structuredClone(HOTEL_SCHEMA.indexes);
  return snapshot;
};
const inspect = (snapshot, expect = 'pending') => evaluate(manifest, snapshot, { expect, now });
const has = (report, code) => report.issues.some(issue => issue.code === code);

test('manifest pins 106 unchanged production migrations and exactly two reviewed hotel files', () => {
  assert.equal(manifest.reviewedProductCommit, TARGET);
  assert.equal(manifest.reviewedProductTree, TARGET_TREE);
  assert.equal(manifest.migrations.filter(row => row.kind === 'historical').length, 106);
  assert.equal(manifest.migrations.length, 108);
  assert.equal(manifest.schemaFiles.length, 9);
  assert.equal(verifyCheckout(repo, manifest).schemaAndMigrationWorkingTreeVerified, true);
  assert.deepEqual(manifest.migrations.filter(row => row.kind === 'hotel').map(row => row.name), Object.keys(HOTEL));
  for (const name of ['20261123013000_message_delivery_receipt_capture', '20261123014500_message_delivery_account_binding', '20261123130000_message_delivery_receipt_processing']) {
    assert.equal(manifest.migrations.find(row => row.name === name)?.kind, 'historical');
  }
});

test('two pending hotel migrations permit only the separate migration step, never backend start', () => {
  const report = inspect(pendingSnapshot());
  assert.equal(report.status, 'READY_FOR_HOTEL_MIGRATIONS');
  assert.equal(report.mayRunSeparateHotelMigrationStep, true);
  assert.equal(report.mayStartHotelBackend, false);
});

test('missing production history and an unexpected migration block release', () => {
  const snapshot = pendingSnapshot();
  snapshot.ledger.pop();
  snapshot.ledger.push({ name: '20261130170000_unrelated_change', checksum: 'a'.repeat(64), finishedAt: '2026-11-29T23:11:07Z', rolledBackAt: null });
  const report = inspect(snapshot);
  assert.equal(report.status, 'BLOCKED');
  assert.equal(has(report, 'PRODUCTION_MIGRATION_NOT_APPLIED'), true);
  assert.equal(has(report, 'UNEXPECTED_LEDGER_MIGRATION'), true);
});

test('changed historical and hotel checksums block release', () => {
  for (const kind of ['historical', 'hotel']) {
    const snapshot = appliedSnapshot();
    const migration = manifest.migrations.find(row => row.kind === kind);
    snapshot.ledger.find(row => row.name === migration.name).checksum = '0'.repeat(64);
    assert.equal(has(inspect(snapshot, 'applied'), 'MIGRATION_CHECKSUM_MISMATCH'), true);
  }
});

test('unresolved failure blocks even if an older successful row exists', () => {
  const snapshot = pendingSnapshot();
  snapshot.ledger.push({ ...snapshot.ledger[0], finishedAt: null });
  const report = inspect(snapshot);
  assert.equal(report.status, 'BLOCKED');
  assert.equal(has(report, 'MIGRATION_UNFINISHED_OR_FAILED'), true);
});

test('completed same-checksum retry is allowed, duplicate successful application is blocked', () => {
  const snapshot = pendingSnapshot();
  snapshot.ledger.push({ ...snapshot.ledger[0], finishedAt: null, rolledBackAt: '2026-11-28T00:00:00Z' });
  assert.equal(inspect(snapshot).status, 'READY_FOR_HOTEL_MIGRATIONS');
  snapshot.ledger.push({ ...snapshot.ledger[0] });
  assert.equal(has(inspect(snapshot), 'DUPLICATE_SUCCESSFUL_MIGRATION'), true);
});

test('partial hotel sequence or DDL remnants without ledger require review', () => {
  const partial = pendingSnapshot();
  partial.ledger.push(done(manifest.migrations.find(row => row.kind === 'hotel')));
  assert.equal(has(inspect(partial), 'PARTIAL_HOTEL_MIGRATION_SEQUENCE'), true);
  const remnants = pendingSnapshot();
  remnants.tables.push({ name: 'HotelSetup', kind: 'r' });
  assert.equal(has(inspect(remnants), 'HOTEL_OBJECTS_WITHOUT_COMPLETED_LEDGER'), true);
});

test('postflight needs both ledger completion and matching catalog before allowing backend start', () => {
  const report = inspect(appliedSnapshot(), 'applied');
  assert.equal(report.status, 'READY_FOR_HOTEL_BACKEND');
  assert.equal(report.mayStartHotelBackend, true);
  assert.equal(report.mayRunSeparateHotelMigrationStep, false);
  const absent = appliedSnapshot();
  absent.tables = absent.tables.filter(row => row.name !== 'HotelSetup');
  assert.equal(inspect(absent, 'applied').status, 'BLOCKED');
});

test('postflight rejects missing column, invalid index and tenant FK missing organization scope', () => {
  const snapshot = appliedSnapshot();
  snapshot.columns = snapshot.columns.filter(row => !(row.table === 'OrganizationInvitation' && row.name === 'hotelSetupId'));
  snapshot.indexes.find(row => row.name === 'HotelSetup_organizationId_id_key').valid = false;
  snapshot.foreignKeys.find(row => row.table === 'OrganizationInvitation').columns = ['hotelSetupId'];
  const report = inspect(snapshot, 'applied');
  assert.equal(report.status, 'BLOCKED');
  for (const code of ['HOTEL_COLUMN_MISMATCH', 'HOTEL_INDEX_MISMATCH', 'HOTEL_FK_MISMATCH']) assert.equal(has(report, code), true);
});

test('stale snapshots, non-read-only collection and wrong requested phase cannot pass', () => {
  const snapshot = pendingSnapshot();
  snapshot.capturedAt = '2026-11-29T18:00:00Z';
  snapshot.transactionReadOnly = false;
  const report = inspect(snapshot, 'applied');
  for (const code of ['SNAPSHOT_STALE_OR_INVALID_TIME', 'SNAPSHOT_NOT_READ_ONLY_CONSISTENT', 'HOTEL_BACKEND_SCHEMA_NOT_READY']) assert.equal(has(report, code), true);
  assert.equal(report.mayStartHotelBackend, false);
});

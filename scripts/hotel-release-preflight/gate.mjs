#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, lstatSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const BASE = '06c89bfa639e3763ac7d82aecec064ae903985e1';
export const TARGET = '7c686f424375926e46ecb23e8e7b813c1554a6ad';
export const TARGET_TREE = '96b33e9218ab560d3fa5226429963f3fb994b68b';
export const HOTEL = Object.freeze({
  '20261130140000_managed_hotel_setup': '618908b8535d07d2d03670f0665c93372a51ee40c98dbdf98a91c06ea1f052ba',
  '20261130160000_hotel_owner_access': 'b18f6742a85591c0bfc0602b1dbe0d1b9e6d2ab25ffdb3b548df248b9fbb3d6b',
});
const HOTEL_TABLES = ['HotelSetup', 'HotelSetupCategory', 'HotelSetupRoom', 'HotelSetupActivity'];
const ADDON_FK = 'OrganizationInvitation_organizationId_hotelSetupId_fkey';
const ADDON_INDEX = 'OrganizationInvitation_hotelSetupId_createdAt_idx';
const sha256 = value => createHash('sha256').update(value).digest('hex');
const fail = code => { throw Object.assign(new Error(code), { safeCode: code }); };
const validName = value => typeof value === 'string' && /^\d{14}_[a-zA-Z0-9_]+$/.test(value);

function git(repo, args) {
  try { return execFileSync('git', ['-C', repo, ...args], { encoding: null, maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }); }
  catch { fail('PINNED_GIT_OBJECT_UNAVAILABLE'); }
}

function migrationFiles(repo, revision) {
  const files = new Map();
  const entries = git(repo, ['ls-tree', '-rz', revision, '--', 'prisma/migrations']).toString().split('\0').filter(Boolean);
  for (const entry of entries) {
    const [header, path] = entry.split('\t');
    const [mode, type, oid] = header.split(' ');
    if (mode !== '100644' || type !== 'blob') fail('MIGRATION_NOT_REGULAR_FILE');
    if (path === 'prisma/migrations/migration_lock.toml') continue;
    const matched = /^prisma\/migrations\/(\d{14}_[a-zA-Z0-9_]+)\/migration\.sql$/.exec(path);
    if (!matched || files.has(matched[1])) fail('UNEXPECTED_MIGRATION_PATH');
    files.set(matched[1], sha256(git(repo, ['cat-file', 'blob', oid])));
  }
  return files;
}

export function buildManifest(repo) {
  const tree = git(repo, ['rev-parse', TARGET + '^{tree}']).toString().trim();
  if (tree !== TARGET_TREE) fail('TARGET_TREE_MISMATCH');
  const parent = git(repo, ['rev-parse', TARGET + '^']).toString().trim();
  if (parent !== BASE) fail('TARGET_BASE_MISMATCH');
  const historical = migrationFiles(repo, BASE);
  const target = migrationFiles(repo, TARGET);
  if (historical.size !== 106 || target.size !== 108) fail('MIGRATION_SET_SIZE_MISMATCH');
  for (const [name, checksum] of historical) {
    if (target.get(name) !== checksum) fail('PRODUCTION_MIGRATION_REMOVED_OR_MODIFIED');
  }
  for (const [name, checksum] of target) {
    if (!historical.has(name) && HOTEL[name] !== checksum) fail('UNREVIEWED_MIGRATION_ADDED');
  }
  for (const [name, checksum] of Object.entries(HOTEL)) {
    if (historical.has(name) || target.get(name) !== checksum) fail('HOTEL_MIGRATION_MISMATCH');
  }
  const beforeLock = git(repo, ['show', BASE + ':prisma/migrations/migration_lock.toml']);
  const afterLock = git(repo, ['show', TARGET + ':prisma/migrations/migration_lock.toml']);
  if (!beforeLock.equals(afterLock)) fail('MIGRATION_PROVIDER_CHANGED');
  return {
    formatVersion: 1, productionBase: BASE, reviewedProductCommit: TARGET, reviewedProductTree: TARGET_TREE,
    migrationProviderLockSha256: sha256(afterLock),
    schemaFiles: git(repo, ['ls-tree', '-rz', TARGET, '--', 'prisma', 'prisma.config.ts']).toString().split('\0').filter(Boolean).flatMap(entry => {
      const [header, path] = entry.split('\t');
      if (!path.endsWith('.prisma') && path !== 'prisma.config.ts') return [];
      const [mode, type, oid] = header.split(' ');
      if (mode !== '100644' || type !== 'blob') fail('SCHEMA_NOT_REGULAR_FILE');
      return [{ path, checksum: sha256(git(repo, ['cat-file', 'blob', oid])) }];
    }),
    migrations: [...target].sort(([a], [b]) => a.localeCompare(b)).map(([name, checksum]) => ({
      name, checksum, kind: historical.has(name) ? 'historical' : 'hotel',
    })),
  };
}

export function verifyCheckout(repo, manifest) {
  if (!lstatSync(resolve(repo, 'prisma')).isDirectory() || lstatSync(resolve(repo, 'prisma')).isSymbolicLink()) fail('SCHEMA_WORKTREE_ROOT_INVALID');
  const checkoutCommit = git(repo, ['rev-parse', 'HEAD']).toString().trim();
  git(repo, ['merge-base', '--is-ancestor', TARGET, checkoutCommit]);
  const current = migrationFiles(repo, checkoutCommit);
  if (current.size !== manifest.migrations.length || manifest.migrations.some(row => current.get(row.name) !== row.checksum)) fail('CHECKOUT_MIGRATIONS_DIFFER_FROM_REVIEWED_PRODUCT');
  const expectedFiles = new Map(manifest.migrations.map(row => ['prisma/migrations/' + row.name + '/migration.sql', row.checksum]));
  expectedFiles.set('prisma/migrations/migration_lock.toml', manifest.migrationProviderLockSha256);
  for (const row of manifest.schemaFiles) expectedFiles.set(row.path, row.checksum);
  for (const [path, checksum] of expectedFiles) {
    const absolute = resolve(repo, path);
    if (!lstatSync(absolute).isFile() || sha256(readFileSync(absolute)) !== checksum || sha256(git(repo, ['show', checkoutCommit + ':' + path])) !== checksum) fail('CHECKOUT_OR_WORKTREE_SCHEMA_MISMATCH');
  }
  function walk(path) {
    for (const item of readdirSync(resolve(repo, path), { withFileTypes: true })) {
      const child = path + '/' + item.name;
      if (item.isSymbolicLink()) fail('SCHEMA_WORKTREE_SYMLINK');
      if (item.isDirectory()) walk(child);
      else if ((child.startsWith('prisma/migrations/') || child.endsWith('.prisma')) && !expectedFiles.has(child)) fail('UNREVIEWED_SCHEMA_OR_MIGRATION_FILE');
    }
  }
  walk('prisma');
  return { checkoutCommit, schemaAndMigrationWorkingTreeVerified: true };
}

// Types are PostgreSQL catalog type names. Only the new hotel objects are inspected.
const columns = {
  HotelSetup: {
    id: ['text', false], organizationId: ['text', false], clientRequestId: ['uuid', false],
    requestFingerprint: ['varchar', false, 64], name: ['varchar', false, 120],
    address1: ['varchar', true, 255], city: ['varchar', true, 100], region: ['varchar', true, 100],
    country: ['varchar', true, 100], postalCode: ['varchar', true, 32], timezone: ['varchar', true, 100],
    checkInTime: ['varchar', true, 5], checkOutTime: ['varchar', true, 5],
    ownerName: ['varchar', true, 120], ownerEmail: ['varchar', true, 320],
    status: ['HotelSetupStatus', false], version: ['int4', false],
    createdByUserId: ['text', false], updatedByUserId: ['text', false],
    createdAt: ['timestamp', false, null, 3], updatedAt: ['timestamp', false, null, 3],
  },
  HotelSetupCategory: { id: ['text', false], hotelSetupId: ['text', false], key: ['uuid', false],
    name: ['varchar', false, 120], nameKey: ['varchar', false, 240], capacity: ['int4', false], position: ['int4', false] },
  HotelSetupRoom: { id: ['text', false], hotelSetupId: ['text', false], key: ['uuid', false],
    label: ['varchar', false, 40], labelKey: ['varchar', false, 80], categoryKey: ['uuid', false],
    floor: ['varchar', true, 40], position: ['int4', false] },
  HotelSetupActivity: { id: ['text', false], hotelSetupId: ['text', false], version: ['int4', false],
    action: ['HotelSetupActivityAction', false], actorUserId: ['text', false], actorName: ['varchar', false, 320],
    createdAt: ['timestamp', false, null, 3] },
  OrganizationInvitation: { hotelSetupId: ['text', true] },
};

const enums = {
  HotelSetupStatus: ['PREPARING', 'PENDING_CONNECTIONS'],
  HotelSetupActivityAction: ['CREATED', 'UPDATED', 'STRUCTURE_SUBMITTED', 'OWNER_INVITATION_CREATED', 'OWNER_INVITATION_REVOKED'],
};
const fk = (table, name, own, target, foreign, deletion) => ({ table, name, columns: own,
  referencedSchema: 'public', referencedTable: target, referencedColumns: foreign,
  onDelete: deletion, onUpdate: 'c', validated: true, deferrable: false });
const foreignKeys = [
  fk('HotelSetup', 'HotelSetup_organizationId_fkey', ['organizationId'], 'Organization', ['id'], 'r'),
  fk('HotelSetup', 'HotelSetup_createdByUserId_fkey', ['createdByUserId'], 'DashboardUser', ['id'], 'r'),
  fk('HotelSetup', 'HotelSetup_updatedByUserId_fkey', ['updatedByUserId'], 'DashboardUser', ['id'], 'r'),
  fk('HotelSetupCategory', 'HotelSetupCategory_hotelSetupId_fkey', ['hotelSetupId'], 'HotelSetup', ['id'], 'c'),
  fk('HotelSetupRoom', 'HotelSetupRoom_hotelSetupId_fkey', ['hotelSetupId'], 'HotelSetup', ['id'], 'c'),
  fk('HotelSetupRoom', 'HotelSetupRoom_hotelSetupId_categoryKey_fkey', ['hotelSetupId', 'categoryKey'], 'HotelSetupCategory', ['hotelSetupId', 'key'], 'r'),
  fk('HotelSetupActivity', 'HotelSetupActivity_hotelSetupId_fkey', ['hotelSetupId'], 'HotelSetup', ['id'], 'r'),
  fk('HotelSetupActivity', 'HotelSetupActivity_actorUserId_fkey', ['actorUserId'], 'DashboardUser', ['id'], 'r'),
  fk('OrganizationInvitation', ADDON_FK, ['organizationId', 'hotelSetupId'], 'HotelSetup', ['organizationId', 'id'], 'r'),
];
const index = (table, name, keys, unique) => ({ table, name, columns: keys, unique, valid: true, ready: true, partial: false, expressions: false });
const indexes = [
  index('HotelSetup', 'HotelSetup_pkey', ['id'], true),
  index('HotelSetup', 'HotelSetup_clientRequestId_key', ['clientRequestId'], true),
  index('HotelSetup', 'HotelSetup_organizationId_createdAt_idx', ['organizationId', 'createdAt'], false),
  index('HotelSetup', 'HotelSetup_createdAt_id_idx', ['createdAt', 'id'], false),
  index('HotelSetup', 'HotelSetup_organizationId_id_key', ['organizationId', 'id'], true),
  index('HotelSetupCategory', 'HotelSetupCategory_pkey', ['id'], true),
  index('HotelSetupCategory', 'HotelSetupCategory_hotelSetupId_key_key', ['hotelSetupId', 'key'], true),
  index('HotelSetupCategory', 'HotelSetupCategory_hotelSetupId_nameKey_key', ['hotelSetupId', 'nameKey'], true),
  index('HotelSetupRoom', 'HotelSetupRoom_pkey', ['id'], true),
  index('HotelSetupRoom', 'HotelSetupRoom_hotelSetupId_categoryKey_idx', ['hotelSetupId', 'categoryKey'], false),
  index('HotelSetupRoom', 'HotelSetupRoom_hotelSetupId_key_key', ['hotelSetupId', 'key'], true),
  index('HotelSetupRoom', 'HotelSetupRoom_hotelSetupId_labelKey_key', ['hotelSetupId', 'labelKey'], true),
  index('HotelSetupActivity', 'HotelSetupActivity_pkey', ['id'], true),
  index('HotelSetupActivity', 'HotelSetupActivity_hotelSetupId_version_key', ['hotelSetupId', 'version'], true),
  index('OrganizationInvitation', ADDON_INDEX, ['hotelSetupId', 'createdAt'], false),
];

export const HOTEL_SCHEMA = Object.freeze({ columns, enums, foreignKeys, indexes });
const matches = (actual, expected) => Object.entries(expected).every(([key, value]) => JSON.stringify(actual?.[key]) === JSON.stringify(value));

function checkSchema(snapshot, applied, issues) {
  if (!['tables', 'columns', 'enums', 'foreignKeys', 'indexes'].every(key => Array.isArray(snapshot[key]))) {
    issues.push({ code: 'CATALOG_SNAPSHOT_INVALID' }); return;
  }
  for (const name of ['Organization', 'DashboardUser', 'OrganizationInvitation']) {
    if (snapshot.tables.filter(row => row.name === name && row.kind === 'r').length !== 1) issues.push({ code: 'REQUIRED_EXISTING_TABLE_MISSING', object: name });
  }
  if (!applied) {
    const remnants = snapshot.tables.some(row => HOTEL_TABLES.includes(row.name)) ||
      snapshot.columns.some(row => HOTEL_TABLES.includes(row.table) || row.table === 'OrganizationInvitation' && row.name === 'hotelSetupId') ||
      snapshot.enums.some(row => Object.hasOwn(enums, row.name)) ||
      snapshot.foreignKeys.some(row => HOTEL_TABLES.includes(row.table) || row.name === ADDON_FK) ||
      snapshot.indexes.some(row => HOTEL_TABLES.includes(row.table) || row.name === ADDON_INDEX);
    if (remnants) issues.push({ code: 'HOTEL_OBJECTS_WITHOUT_COMPLETED_LEDGER' });
    return;
  }
  for (const name of HOTEL_TABLES) {
    if (snapshot.tables.filter(row => row.name === name && row.kind === 'r').length !== 1) issues.push({ code: 'HOTEL_TABLE_MISSING_OR_WRONG_KIND', object: name });
  }
  for (const [table, fields] of Object.entries(columns)) {
    for (const [name, [type, nullable, maxLength = null, precision = null]] of Object.entries(fields)) {
      const rows = snapshot.columns.filter(row => row.table === table && row.name === name);
      if (rows.length !== 1 || !matches(rows[0], { type, nullable, maxLength, precision })) issues.push({ code: 'HOTEL_COLUMN_MISMATCH', object: table + '.' + name });
    }
    if (HOTEL_TABLES.includes(table) && snapshot.columns.some(row => row.table === table && !Object.hasOwn(fields, row.name))) issues.push({ code: 'UNEXPECTED_HOTEL_COLUMN', object: table });
  }
  for (const [name, labels] of Object.entries(enums)) {
    const rows = snapshot.enums.filter(row => row.name === name);
    if (rows.length !== 1 || !matches(rows[0], { labels })) issues.push({ code: 'HOTEL_ENUM_MISMATCH', object: name });
  }
  for (const expected of foreignKeys) {
    const rows = snapshot.foreignKeys.filter(row => row.table === expected.table && row.name === expected.name);
    if (rows.length !== 1 || !matches(rows[0], expected)) issues.push({ code: 'HOTEL_FK_MISMATCH', object: expected.name });
  }
  for (const expected of indexes) {
    const rows = snapshot.indexes.filter(row => row.table === expected.table && row.name === expected.name);
    if (rows.length !== 1 || !matches(rows[0], expected)) issues.push({ code: 'HOTEL_INDEX_MISMATCH', object: expected.name });
  }
}

export function evaluate(manifest, snapshot, { expect, now = Date.now(), maxAgeMs = 10 * 60_000 } = {}) {
  const issues = [];
  const issue = (code, name) => issues.push({ code, ...(name && validName(name) ? { migration: name } : {}) });
  if (!['pending', 'applied'].includes(expect)) fail('EXPECTED_PHASE_REQUIRED');
  if (snapshot?.formatVersion !== 1 || !Array.isArray(snapshot.ledger)) fail('SNAPSHOT_FORMAT_INVALID');
  if (snapshot.transactionReadOnly !== true || snapshot.transactionIsolation !== 'repeatable read') issue('SNAPSHOT_NOT_READ_ONLY_CONSISTENT');
  const captured = Date.parse(snapshot.capturedAt);
  if (!Number.isFinite(captured) || captured > now + 60_000 || now - captured > maxAgeMs) issue('SNAPSHOT_STALE_OR_INVALID_TIME');
  const byName = new Map(manifest.migrations.map(row => [row.name, row]));
  const successful = new Set();
  const successes = new Map();
  let resolvedRetries = 0;
  for (const row of snapshot.ledger) {
    if (!row || !validName(row.name) || typeof row.checksum !== 'string') { issue('LEDGER_ROW_INVALID'); continue; }
    const expected = byName.get(row.name);
    if (!expected) { issue('UNEXPECTED_LEDGER_MIGRATION', row.name); continue; }
    if (row.checksum !== expected.checksum) issue('MIGRATION_CHECKSUM_MISMATCH', row.name);
    if (!row.finishedAt && !row.rolledBackAt) { issue('MIGRATION_UNFINISHED_OR_FAILED', row.name); continue; }
    if (row.finishedAt && row.rolledBackAt) { issue('LEDGER_TERMINAL_STATE_INVALID', row.name); continue; }
    if (row.rolledBackAt) {
      if (!Number.isFinite(Date.parse(row.rolledBackAt))) issue('LEDGER_ROLLBACK_TIME_INVALID', row.name);
      if (expected.kind === 'historical') resolvedRetries++;
      continue;
    }
    if (!Number.isFinite(Date.parse(row.finishedAt))) { issue('LEDGER_FINISHED_TIME_INVALID', row.name); continue; }
    successful.add(row.name);
    successes.set(row.name, (successes.get(row.name) || 0) + 1);
  }
  for (const row of manifest.migrations) {
    if (row.kind === 'historical' && !successful.has(row.name)) issue('PRODUCTION_MIGRATION_NOT_APPLIED', row.name);
    if ((successes.get(row.name) || 0) > 1) issue('DUPLICATE_SUCCESSFUL_MIGRATION', row.name);
  }
  const pending = Object.keys(HOTEL).filter(name => !successful.has(name));
  if (pending.length === 1) issue('PARTIAL_HOTEL_MIGRATION_SEQUENCE');
  if (expect === 'pending' && pending.length !== 2) issue('EXPECTED_TWO_PENDING_HOTEL_MIGRATIONS');
  if (expect === 'applied' && pending.length !== 0) issue('HOTEL_BACKEND_SCHEMA_NOT_READY');
  // A rolled-back hotel attempt needs separate review even if its DDL appears absent.
  if (snapshot.ledger.some(row => row?.rolledBackAt && Object.hasOwn(HOTEL, row.name) && !successful.has(row.name))) issue('HOTEL_ROLLBACK_REQUIRES_REVIEW');
  checkSchema(snapshot, pending.length === 0, issues);
  const ok = issues.length === 0;
  return {
    status: ok ? pending.length === 2 ? 'READY_FOR_HOTEL_MIGRATIONS' : 'READY_FOR_HOTEL_BACKEND' : 'BLOCKED',
    reviewedProductCommit: manifest.reviewedProductCommit, reviewedProductTree: manifest.reviewedProductTree,
    productionBase: manifest.productionBase,
    facts: { historicalMigrations: manifest.migrations.filter(row => row.kind === 'historical').length,
      historicalApplied: manifest.migrations.filter(row => row.kind === 'historical' && successful.has(row.name)).length,
      hotelApplied: 2 - pending.length, pendingHotelMigrations: pending, resolvedHistoricalAttempts: resolvedRetries,
      snapshotCollectedAt: Number.isFinite(captured) ? new Date(captured).toISOString() : null },
    mayRunSeparateHotelMigrationStep: ok && pending.length === 2,
    mayStartHotelBackend: ok && pending.length === 0,
    environmentBinding: 'MUST_BE_VERIFIED_BY_OPERATOR_OUTSIDE_OFFLINE_SNAPSHOT',
    scope: 'Pinned migration history and hotel catalog objects; not a full database drift or operational acceptance check.',
    issues,
  };
}

function main(argv) {
  const command = argv.shift();
  const args = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!['--repo', '--snapshot', '--expect'].includes(argv[i]) || !argv[i + 1] || Object.hasOwn(args, argv[i])) fail('ARGUMENTS_INVALID');
    args[argv[i]] = argv[i + 1];
  }
  if (!args['--repo'] || !['manifest', 'check'].includes(command)) fail('ARGUMENTS_INVALID');
  const manifest = buildManifest(resolve(args['--repo']));
  if (command === 'manifest') {
    if (args['--snapshot'] || args['--expect']) fail('ARGUMENTS_INVALID');
    console.log(JSON.stringify(manifest, null, 2)); return;
  }
  if (!args['--snapshot']) fail('SNAPSHOT_REQUIRED');
  const checkout = verifyCheckout(resolve(args['--repo']), manifest);
  const bytes = readFileSync(resolve(args['--snapshot']));
  if (bytes.length > 2 * 1024 * 1024) fail('SNAPSHOT_TOO_LARGE');
  const report = evaluate(manifest, JSON.parse(bytes.toString()), { expect: args['--expect'] });
  console.log(JSON.stringify({ ...report, checkout }, null, 2));
  if (report.status === 'BLOCKED') process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)); }
  catch (error) {
    // Never echo database errors, arbitrary snapshot content, arguments or environment.
    console.error(JSON.stringify({ status: 'BLOCKED', code: error?.safeCode || 'LOCAL_PREFLIGHT_INPUT_ERROR' }));
    process.exitCode = 1;
  }
}

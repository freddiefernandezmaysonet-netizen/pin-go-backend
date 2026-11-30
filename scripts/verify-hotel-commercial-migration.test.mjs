import assert from 'node:assert/strict';
import test from 'node:test';
import { additiveMigrationSuffix } from './verify-hotel-commercial-migration.mjs';

const root = 'prisma/migrations/';
const commercial = root + '20261130180000_hotel_commercial_offers/migration.sql';
const older = root + '20261130160000_hotel_owner_access/migration.sql';
const lock = root + 'migration_lock.toml';
const guest = root + '20261130230000_hotel_guest_register/migration.sql';
const future = root + '20261201000000_future_feature/migration.sql';
const bytes = text => Buffer.from(text);
function reviewed() { return new Map([[lock, bytes('provider = "postgresql"')], [older, bytes('reviewed owner access')], [commercial, bytes('reviewed commercial')]]); }

test('retains the commercial-only checkpoint and orders only added migration files', () => {
  const baseline = reviewed();
  assert.deepEqual(additiveMigrationSuffix(baseline, new Map(baseline)), []);
  const candidate = new Map([...baseline, [future, bytes('later SQL')], [guest, bytes('guest register SQL')]]);
  assert.deepEqual(additiveMigrationSuffix(baseline, candidate), [guest, future]);
});

test('rejects changes or removal of every reviewed migration and provider lock', () => {
  for (const path of [older, commercial, lock]) {
    const baseline = reviewed(), removed = new Map(baseline), changed = new Map(baseline);
    removed.delete(path); changed.set(path, bytes('replacement'));
    assert.throws(() => additiveMigrationSuffix(baseline, removed), /missing/);
    assert.throws(() => additiveMigrationSuffix(baseline, changed), /bytes changed/);
  }
});

test('rejects backdated additions and files outside the migration format', () => {
  for (const path of [root + '20261130170000_backdated/migration.sql', root + 'notes.sql', root + '20261201000000_extra/other.sql', '../migration.sql']) {
    const baseline = reviewed(), candidate = new Map([...baseline, [path, bytes('unexpected SQL')]]);
    assert.throws(() => additiveMigrationSuffix(baseline, candidate), /follow|Unexpected/);
  }
});

test('rejects empty additions and manifests without the immutable checkpoint', () => {
  const baseline = reviewed();
  assert.throws(() => additiveMigrationSuffix(baseline, new Map([...baseline, [guest, bytes('')]])), /must not be empty/);
  const incomplete = new Map(baseline); incomplete.delete(commercial);
  assert.throws(() => additiveMigrationSuffix(incomplete, baseline), /checkpoint/);
});

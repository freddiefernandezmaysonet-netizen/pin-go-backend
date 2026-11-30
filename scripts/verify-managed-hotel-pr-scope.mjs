/**
 * Exact managed-hotel integration scope. This verifies the reviewed product
 * snapshot plus explicit CI/test corrections; it never learns allowed bytes
 * from the candidate or treats a branch name as authorization.
 *
 * The two verifier files are reviewable control code. All product files,
 * corrections and workflow contents are independently bound below.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const REPOSITORY = 'freddiefernandezmaysonet-netizen/pin-go-backend';
export const BASE = '9fda0de07308989aea8c449f922d0586b8ef9b69';
export const REVIEWED = '072858d61f397ea644961414b5ca7dd3c2fa9be9';

// Exact base-to-reviewed delta, including shared auth, schema and server files.
export const REVIEWED_CHANGES = Object.freeze({
  '.github/workflows/managed-hotel-setup.yml': 'A',
  'docs/hotels/managed-setup.md': 'A',
  'package.json': 'M',
  'prisma/migrations/20261130140000_managed_hotel_setup/migration.sql': 'A',
  'prisma/migrations/20261130160000_hotel_owner_access/migration.sql': 'A',
  'prisma/schema.prisma': 'M',
  'src/auth/app-review-login.test.ts': 'M',
  'src/auth/mfa-login.routes.ts': 'M',
  'src/auth/mobile-trusted-device.http.test.ts': 'M',
  'src/routes/admin.branding.routes.test.ts': 'M',
  'src/routes/admin.branding.routes.ts': 'M',
  'src/routes/admin.hotel-setups.routes.test.ts': 'A',
  'src/routes/admin.hotel-setups.routes.ts': 'A',
  'src/routes/auth.routes.ts': 'M',
  'src/routes/dashboard.hotels.routes.ts': 'A',
  'src/routes/hotel-owner-access.routes.test.ts': 'A',
  'src/routes/public.organization-invitation.routes.test.ts': 'M',
  'src/routes/public.organization-invitation.routes.ts': 'M',
  'src/server.ts': 'M',
  'src/services/branding/organization-invitation.service.test.ts': 'M',
  'src/services/branding/organization-invitation.service.ts': 'M',
  'src/services/hotel-owner-access.service.ts': 'A',
  'src/services/hotel-setup.policy.test.ts': 'A',
  'src/services/hotel-setup.policy.ts': 'A',
  'src/services/hotel-setup.service.ts': 'A',
  'src/services/hotel-workspace.service.ts': 'A',
  'tests/managed-hotel-owner-access.database.test.ts': 'A',
  'tests/managed-hotel-setup.database.test.ts': 'A',
  'tsconfig.hotel-setups.json': 'A',
});

// Static fingerprints of individually reviewed corrections and complete
// workflows. Changing content between hook markers is not an exemption.
export const INTEGRATION_HASHES = Object.freeze({
  'src/services/cleaning-reassignment-attention.service.ts': 'e2a06097f728128ee0deca43de133237b6a456537acbec018559632a19c84df9',
  'src/pin-ai/hybrid-fee-stripe.provider.test.ts': 'ec3072c6fdcd02d3e014b13ebb7101f236b8692cc05ea73c839b5765d938260e',
  'src/guest-mobile/ttlock-mobile-access-provider.contract.test.ts': '8eaef9a368292e6596211c5e0ce4b3d5fc75b11072f0352d53fdcd7673e38a2d',
  '.github/workflows/enterprise-auth-e5-login-runtime-shadow.yml': '566bf21d4df9b381f577d459a25d85a498d282f0c22eff45fd1b8e23dcac5fc4',
  '.github/workflows/enterprise-auth-e6-email-otp-canary.yml': 'cd24ba37cf7f957d6b2373438a21db93fae4e8916e8cdaa728844e6108ddd32e',
  '.github/workflows/enterprise-auth-e7-global-email-mfa.yml': '9b81e9802522a35965788ae4cea9de1b5128d734955ea7527c5f0e216fcf274e',
  '.github/workflows/enterprise-auth-e8a-session-binding-shadow.yml': 'f45e38ae732e73d778c8eea3f6729c681cbfac878b63f6fcbe224ad698dcb914',
  '.github/workflows/enterprise-auth-e8b-session-enforcement.yml': 'ab69b0ba9a51bb03cdb3c03b4a73c90932358678ffd29aa7a4b8ded678d82b94',
  '.github/workflows/ota-airbnb-listing-discovery.yml': '94789041dc395018598b4b07ea7b7bb222ac0d68f401a4ef9bd7836666a8c50c',
  '.github/workflows/ota-initial-distribution-enablement.yml': 'b5c67b221b3cef39620abb707d1c771daca1e901b60a00a02d669c2c91941248',
  '.github/workflows/sales-voice-main-integration-certification.yml': 'bee5640cdc4094be8dba0743dbc08c233b3b949c7f3961a75e31bf03194f75fc',
  '.github/workflows/sales-voice-recovery-lease-certification.yml': '76cb7d49c9df6f8bb7ea4acef4b39fb708aa3f504b5db9f8c317e8542358e4c9',
  '.github/workflows/sales-voice-live-sip-mount-v1.yml': '634d9728896aa6934a5f7c4bd66cec6e6f7bc82bdb0d7c18b54b2891954a075a',
  '.github/workflows/sales-voice-crm-foundation-v1.yml': '9b2da5e2878c051359906ccd9eef45dc7e64f392f2010a218c2f3baaf4d5de60',
});

export const CONTROLS = Object.freeze([
  'scripts/verify-managed-hotel-pr-scope.mjs',
  'scripts/verify-managed-hotel-pr-scope.test.mjs',
]);
export const EXPECTED_CHANGES = Object.freeze({
  ...REVIEWED_CHANGES,
  ...Object.fromEntries(Object.keys(INTEGRATION_HASHES).map(path => [path, 'M'])),
  ...Object.fromEntries(CONTROLS.map(path => [path, 'A'])),
});
export const EXPECTED_PATHS = Object.freeze(Object.keys(EXPECTED_CHANGES).sort());

export function validateEvent(event, env) {
  assert.equal(env.GITHUB_EVENT_NAME, 'pull_request', 'Only a pull_request event is permitted');
  assert.equal(env.GITHUB_REPOSITORY, REPOSITORY, 'Unexpected workflow repository');
  const pr = event?.pull_request;
  assert.equal(pr?.head?.repo?.full_name, REPOSITORY, 'Fork candidates are not permitted');
  assert.equal(pr?.base?.repo?.full_name, REPOSITORY, 'Unexpected base repository');
  assert.equal(pr?.base?.ref, 'main', 'The target must be main');
  assert.equal(pr?.base?.sha, BASE, 'The base changed; review the exact scope again');
  assert.equal(typeof pr?.head?.sha, 'string', 'Missing candidate SHA');
  assert.match(pr.head.sha, /^[0-9a-f]{40}$/, 'Invalid candidate SHA');
  // A PR number or branch label cannot approve content. The caller may use a
  // branch to select this verifier, but every byte is still checked below.
  return pr.head.sha;
}

export function parseChanges(raw) {
  const parts = String(raw).split('\0');
  if (parts.at(-1) === '') parts.pop();
  assert.equal(parts.length % 2, 0, 'Malformed Git change records');
  const changes = [];
  for (let i = 0; i < parts.length; i += 2) {
    const status = parts[i], path = parts[i + 1];
    assert.match(status, /^[AM]$/, 'Only expected additions and modifications are permitted');
    assert.ok(path, 'Missing changed path');
    changes.push({ status, path });
  }
  return changes;
}

export function parseModes(raw) {
  const modes = new Map();
  for (const record of String(raw).split('\0').filter(Boolean)) {
    const match = /^([0-9]{6}) (blob|tree|commit) [0-9a-f]{40}\t(.+)$/.exec(record);
    assert.ok(match, 'Malformed Git tree entry');
    assert.equal(match[2], 'blob', 'Only regular file blobs are permitted');
    assert.ok(!modes.has(match[3]), 'Duplicate Git tree path');
    modes.set(match[3], match[1]);
  }
  return modes;
}

function checkChanges(changes, expected, label) {
  assert.equal(new Set(changes.map(change => change.path)).size, changes.length, label + ': duplicate paths');
  assert.deepEqual(changes.map(change => change.path).sort(), Object.keys(expected).sort(), label + ': unexpected file scope');
  for (const { path, status } of changes) {
    assert.equal(status, expected[path], label + ': unexpected change kind for ' + path);
  }
}

function bytes(value) {
  assert.ok(Buffer.isBuffer(value), 'File content must be raw bytes');
  return value;
}

export function verifySnapshot({ changes, candidateFiles, reviewedFiles, modes }) {
  checkChanges(changes, EXPECTED_CHANGES, 'Candidate');
  assert.deepEqual([...candidateFiles.keys()].sort(), EXPECTED_PATHS, 'Missing or extra candidate file bytes');
  assert.deepEqual([...modes.keys()].sort(), EXPECTED_PATHS, 'Missing or extra candidate tree entries');
  assert.deepEqual([...reviewedFiles.keys()].sort(), Object.keys(REVIEWED_CHANGES).sort(), 'Incorrect reviewed snapshot files');
  for (const path of EXPECTED_PATHS) {
    assert.equal(modes.get(path), '100644', 'Unexpected file mode or symlink: ' + path);
    assert.ok(bytes(candidateFiles.get(path)).length, 'Empty candidate file: ' + path);
  }
  for (const path of Object.keys(REVIEWED_CHANGES)) {
    assert.ok(bytes(candidateFiles.get(path)).equals(bytes(reviewedFiles.get(path))), 'Reviewed product content changed: ' + path);
  }
  for (const [path, expected] of Object.entries(INTEGRATION_HASHES)) {
    const actual = createHash('sha256').update(bytes(candidateFiles.get(path))).digest('hex');
    assert.equal(actual, expected, 'Reviewed integration content changed: ' + path);
  }
}

function trackedEntries(raw) {
  const entries = [], paths = new Set();
  for (const record of String(raw).split('\0').filter(Boolean)) {
    const match = /^(100644|100755) blob ([0-9a-f]{40})\t([^\0]+)$/.exec(record);
    assert.ok(match, 'Tracked candidate entries must be regular files');
    const [, mode, oid, path] = match;
    assert.ok(!paths.has(path), 'Duplicate tracked path');
    const parts = path.split('/');
    assert.ok(parts.every(part => part && part !== '.' && part !== '..'), 'Invalid tracked path');
    paths.add(path);
    entries.push({ mode, oid, path, parts });
  }
  assert.ok(entries.length, 'Candidate tree must contain tracked files');
  return entries;
}

function batchBlobs(raw, objectIds) {
  assert.ok(Buffer.isBuffer(raw), 'Git object output must be raw bytes');
  const blobs = new Map();
  let offset = 0;
  for (const oid of objectIds) {
    const end = raw.indexOf(10, offset);
    assert.ok(end >= offset, 'Missing Git object header');
    const header = /^([0-9a-f]{40}) blob ([0-9]+)$/.exec(raw.subarray(offset, end).toString('ascii'));
    assert.ok(header, 'Expected a Git blob object');
    assert.equal(header[1], oid, 'Unexpected Git object order');
    const size = Number(header[2]);
    assert.ok(Number.isSafeInteger(size), 'Invalid Git object size');
    offset = end + 1;
    assert.ok(offset + size < raw.length, 'Truncated Git blob');
    assert.equal(raw[offset + size], 10, 'Missing Git object separator');
    blobs.set(oid, raw.subarray(offset, offset + size));
    offset += size + 1;
  }
  assert.equal(offset, raw.length, 'Unexpected extra Git object output');
  return blobs;
}

/**
 * Compare the actual filesystem with EVERY tracked candidate blob, including
 * protected files outside the declared delta. Git's index flags can hide edits
 * from diff, so neither diff nor index metadata is evidence for this check.
 * The git adapter accepts a final Buffer as standard input for --batch.
 */
export function verifyTrackedWorkspace(git, candidate, workspaceRoot = process.cwd()) {
  const entries = trackedEntries(git('ls-tree', '-r', '-z', candidate));
  const objectIds = [...new Set(entries.map(entry => entry.oid))];
  const blobs = batchBlobs(git('cat-file', '--batch', Buffer.from(objectIds.join('\n') + '\n')), objectIds);
  const root = realpathSync(workspaceRoot), checkedDirectories = new Set();
  for (const { path, parts, mode, oid } of entries) {
    for (let depth = 1; depth < parts.length; depth++) {
      const directory = parts.slice(0, depth).join('/');
      if (checkedDirectories.has(directory)) continue;
      const stat = lstatSync(join(root, directory));
      assert.ok(stat.isDirectory() && !stat.isSymbolicLink(), 'Tracked parent is not a real directory: ' + directory);
      checkedDirectories.add(directory);
    }
    const target = join(root, path), stat = lstatSync(target);
    assert.ok(stat.isFile() && !stat.isSymbolicLink(), 'Tracked workspace file type changed: ' + path);
    // Git records the executable bit, not host-specific write permissions.
    assert.equal(stat.mode & 0o111 ? '100755' : '100644', mode, 'Tracked workspace file mode changed: ' + path);
    assert.ok(readFileSync(target).equals(blobs.get(oid)), 'Tracked workspace bytes changed: ' + path);
  }
}

export function inspectCandidate(git, event, env, workspaceRoot = process.cwd()) {
  const candidate = validateEvent(event, env);
  const text = (...args) => git(...args).toString('utf8').trim();
  assert.equal(text('merge-base', BASE, candidate), BASE, 'Pinned base must be a candidate ancestor');
  assert.equal(text('merge-base', REVIEWED, candidate), REVIEWED, 'Reviewed snapshot must be a candidate ancestor');
  const candidateTree = text('rev-parse', candidate + '^{tree}');
  assert.equal(candidateTree, text('rev-parse', 'HEAD^{tree}'), 'Checkout does not execute the exact candidate tree');
  // A GitHub merge commit is accepted when its tree is identical. Also reject
  // changes made after checkout, including staged or untracked source files.
  git('diff', '--exit-code', candidate, 'HEAD', '--');
  git('diff', '--exit-code', 'HEAD', '--');
  git('diff', '--cached', '--exit-code', 'HEAD', '--');
  assert.equal(text('ls-files', '--others', '--exclude-standard'), '', 'Untracked files require review');

  const reviewedChanges = parseChanges(git('diff', '--name-status', '--no-renames', '-z', BASE, REVIEWED, '--'));
  checkChanges(reviewedChanges, REVIEWED_CHANGES, 'Pinned snapshot');
  const changes = parseChanges(git('diff', '--name-status', '--no-renames', '-z', BASE, candidate, '--'));
  // Reject out-of-scope paths before attempting to read candidate content.
  checkChanges(changes, EXPECTED_CHANGES, 'Candidate');
  const modes = parseModes(git('ls-tree', '-r', '-z', candidate, '--', ...EXPECTED_PATHS));
  const candidateFiles = new Map(EXPECTED_PATHS.map(path => [path, git('show', candidate + ':' + path)]));
  const reviewedFiles = new Map(Object.keys(REVIEWED_CHANGES).map(path => [path, git('show', REVIEWED + ':' + path)]));
  verifySnapshot({ changes, candidateFiles, reviewedFiles, modes });
  verifyTrackedWorkspace(git, candidate, workspaceRoot);
  git('diff', '--check', BASE, candidate, '--');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  assert.equal(process.argv.length, 2, 'This verifier accepts no bypass or update arguments');
  assert.ok(process.env.GITHUB_EVENT_PATH, 'Missing GitHub event payload');
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const git = (...args) => {
    const input = Buffer.isBuffer(args.at(-1)) ? args.pop() : undefined;
    return execFileSync('git', args, { input, maxBuffer: 64 * 1024 * 1024 });
  };
  inspectCandidate(git, event, process.env);
  console.log('PASS exact managed-hotel candidate, shared auth, migrations and CI integration; functional suites remain required.');
}

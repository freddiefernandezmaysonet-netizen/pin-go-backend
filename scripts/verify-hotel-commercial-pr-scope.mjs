/**
 * One reviewed commercial-offer integration on the frozen managed-hotel base.
 * Product bytes are pinned by immutable Git objects. Only this verifier, its
 * adversarial tests and one literal OTA dispatch hook may extend that snapshot.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseChanges, parseModes, verifyTrackedWorkspace } from './verify-managed-hotel-pr-scope.mjs';

export const REPOSITORY = 'freddiefernandezmaysonet-netizen/pin-go-backend';
export const BASE = '4b854ff0fd0af0e0e9f6eb1d8a1e391ef4714ecc';
export const BASE_REF = 'release/managed-hotel-on-production-06c89bf';
export const REVIEWED = '8f118c6db368e213d8bbd4c9d3ffd39378695e60';
export const REVIEWED_TREE = '0200294bc22754e25784a488c06f8438d354253e';
export const OTA_WORKFLOW = '.github/workflows/ota-airbnb-listing-discovery.yml';

export const PRODUCT_CHANGES = Object.freeze({
  '.github/workflows/hotel-commercial-offers.yml': 'A',
  'docs/hotels/commercial-offers.md': 'A',
  'package.json': 'M',
  'prisma/migrations/20261130180000_hotel_commercial_offers/migration.sql': 'A',
  'prisma/schema.prisma': 'M',
  'scripts/verify-hotel-commercial-migration.mjs': 'A',
  'src/routes/hotel-commercial.routes.test.ts': 'A',
  'src/routes/hotel-commercial.routes.ts': 'A',
  'src/server.ts': 'M',
  'src/services/hotel-commercial-stripe.config.ts': 'A',
  'src/services/hotel-commercial-stripe.provider.test.ts': 'A',
  'src/services/hotel-commercial-stripe.provider.ts': 'A',
  'src/services/hotel-commercial-stripe.service.ts': 'A',
  'src/services/hotel-commercial-stripe.test-fixtures.ts': 'A',
  'src/services/hotel-commercial.policy.test.ts': 'A',
  'src/services/hotel-commercial.policy.ts': 'A',
  'src/services/hotel-commercial.service.ts': 'A',
  'src/webhooks/stripe.webhook.ts': 'M',
  'tests/hotel-commercial-stripe.database.test.ts': 'A',
  'tests/hotel-commercial-webhook.integration.test.ts': 'A',
  'tests/hotel-commercial.database.test.ts': 'A',
  'tsconfig.hotel-commercial.json': 'A',
});
export const CONTROLS = Object.freeze([
  'scripts/verify-hotel-commercial-pr-scope.mjs',
  'scripts/verify-hotel-commercial-pr-scope.test.mjs',
]);
export const INTEGRATION_CHANGES = Object.freeze({
  ...Object.fromEntries(CONTROLS.map(path => [path, 'A'])),
  [OTA_WORKFLOW]: 'M',
});
export const INTEGRATION_PATHS = Object.freeze(Object.keys(INTEGRATION_CHANGES).sort());

// This exits only the existing scope step. Every subsequent OTA certification
// step, every old profile and all other workflow bytes must remain identical.
export const OTA_ORIGINAL_OPEN = '          if [ "${GITHUB_BASE_REF:-}" = "release/cleaning-538-on-production-8e2e9274" ]; then\n';
export const OTA_COMMERCIAL_HOOK = [
  '          if [ "${GITHUB_HEAD_REF:-}" = "feat/hotel-commercial-offers" ]; then',
  '            node --test scripts/verify-hotel-commercial-pr-scope.test.mjs',
  '            node scripts/verify-hotel-commercial-pr-scope.mjs',
  '            exit 0',
  '          fi',
  '',
].join('\n');

export function expectedOtaWorkflow(snapshot) {
  assert.ok(Buffer.isBuffer(snapshot), 'Snapshot workflow must be raw bytes');
  const needle = Buffer.from(OTA_ORIGINAL_OPEN);
  const position = snapshot.indexOf(needle);
  assert.ok(position >= 0 && snapshot.indexOf(needle, position + needle.length) === -1,
    'The reviewed OTA insertion point must be unique');
  return Buffer.concat([snapshot.subarray(0, position), Buffer.from(OTA_COMMERCIAL_HOOK), snapshot.subarray(position)]);
}

export function validateCommercialEvent(event, env) {
  assert.equal(env.GITHUB_EVENT_NAME, 'pull_request', 'Only a pull_request event is permitted');
  assert.equal(env.GITHUB_REPOSITORY, REPOSITORY, 'Unexpected workflow repository');
  const pr = event?.pull_request;
  assert.equal(pr?.head?.repo?.full_name, REPOSITORY, 'Fork candidates are not permitted');
  assert.equal(pr?.base?.repo?.full_name, REPOSITORY, 'Unexpected base repository');
  assert.equal(pr?.base?.ref, BASE_REF, 'Unexpected commercial integration target');
  assert.equal(pr?.base?.sha, BASE, 'Managed-hotel base changed; review the exact integration again');
  assert.equal(typeof pr?.head?.sha, 'string', 'Missing candidate SHA');
  assert.match(pr.head.sha, /^[0-9a-f]{40}$/, 'Invalid candidate SHA');
  // The workflow branch label selects this profile; it cannot approve bytes.
  return pr.head.sha;
}

function checkChanges(changes, expected, label) {
  assert.equal(new Set(changes.map(change => change.path)).size, changes.length, label + ': duplicate paths');
  assert.deepEqual(changes.map(change => change.path).sort(), Object.keys(expected).sort(), label + ': unexpected file scope');
  for (const { path, status } of changes) assert.equal(status, expected[path], label + ': unexpected change kind for ' + path);
}

export function verifyCommercialFiles({ changes, candidateFiles, snapshotWorkflow, modes }) {
  checkChanges(changes, INTEGRATION_CHANGES, 'Commercial CI integration');
  assert.deepEqual([...candidateFiles.keys()].sort(), INTEGRATION_PATHS, 'Incorrect integration file bytes');
  assert.deepEqual([...modes.keys()].sort(), INTEGRATION_PATHS, 'Incorrect integration tree entries');
  for (const path of INTEGRATION_PATHS) {
    assert.equal(modes.get(path), '100644', 'Unexpected file mode or symlink: ' + path);
    const content = candidateFiles.get(path);
    assert.ok(Buffer.isBuffer(content) && content.length, 'Missing or empty integration file: ' + path);
  }
  assert.ok(candidateFiles.get(OTA_WORKFLOW).equals(expectedOtaWorkflow(snapshotWorkflow)),
    'The OTA workflow changed outside its literal commercial dispatch hook');
}

export function verifyCommercialCheckout(git, candidate, env) {
  const text = (...args) => git(...args).toString('utf8').trim();
  assert.equal(text('merge-base', BASE, REVIEWED), BASE, 'Reviewed product must descend from the managed-hotel base');
  assert.equal(text('rev-parse', REVIEWED + '^{tree}'), REVIEWED_TREE, 'Unexpected reviewed commercial product tree');
  assert.equal(text('merge-base', REVIEWED, candidate), REVIEWED, 'Candidate must descend from the reviewed commercial product');
  const head = text('rev-parse', 'HEAD');
  const tree = text('rev-parse', candidate + '^{tree}');
  assert.equal(tree, text('rev-parse', 'HEAD^{tree}'), 'Checkout does not execute the exact candidate tree');
  if (head !== candidate) {
    assert.equal(env.GITHUB_SHA, head, 'Unexpected checkout SHA');
    assert.deepEqual(text('rev-list', '--parents', '-n', '1', 'HEAD').split(' '), [head, BASE, candidate],
      'Only the exact base/candidate GitHub merge checkout is permitted');
  }
}

export function inspectCommercialCandidate(git, event, env, workspaceRoot = process.cwd()) {
  const candidate = validateCommercialEvent(event, env);
  const text = (...args) => git(...args).toString('utf8').trim();
  verifyCommercialCheckout(git, candidate, env);
  git('diff', '--exit-code', candidate, 'HEAD', '--');
  git('diff', '--exit-code', 'HEAD', '--');
  git('diff', '--cached', '--exit-code', 'HEAD', '--');
  assert.equal(text('ls-files', '--others', '--exclude-standard'), '', 'Untracked files require review');

  // Pin the complete reviewed product tree and its declared base delta. Any
  // further product, migration, documentation or existing-control edit fails.
  const snapshotChanges = parseChanges(git('diff', '--name-status', '--no-renames', '-z', BASE, REVIEWED, '--'));
  checkChanges(snapshotChanges, PRODUCT_CHANGES, 'Reviewed commercial product');
  const changes = parseChanges(git('diff', '--name-status', '--no-renames', '-z', REVIEWED, candidate, '--'));
  checkChanges(changes, INTEGRATION_CHANGES, 'Commercial CI integration');
  const modes = parseModes(git('ls-tree', '-r', '-z', candidate, '--', ...INTEGRATION_PATHS));
  const candidateFiles = new Map(INTEGRATION_PATHS.map(path => [path, git('show', candidate + ':' + path)]));
  verifyCommercialFiles({ changes, candidateFiles, modes, snapshotWorkflow: git('show', REVIEWED + ':' + OTA_WORKFLOW) });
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
  inspectCommercialCandidate(git, event, process.env);
  console.log('PASS exact reviewed commercial product and literal CI dispatch; all subsequent OTA certifications remain required.');
}

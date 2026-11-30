/**
 * One reviewed production-preserving hotel release. The product is bound to
 * immutable Git objects; operational files have individually reviewed hashes.
 * The two verifier files are reviewable control code, not product exemptions.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  EXPECTED_CHANGES as HOTEL_CHANGES,
  parseChanges, parseModes, verifyTrackedWorkspace,
} from './verify-managed-hotel-pr-scope.mjs';

export const REPOSITORY = 'freddiefernandezmaysonet-netizen/pin-go-backend';
export const BASE = '06c89bfa639e3763ac7d82aecec064ae903985e1';
export const BASE_REF = 'release/cleaning-538-on-production-8e2e9274';
export const REVIEWED = '7c686f424375926e46ecb23e8e7b813c1554a6ad';
export const REVIEWED_TREE = '96b33e9218ab560d3fa5226429963f3fb994b68b';
export const OTA_WORKFLOW = '.github/workflows/ota-airbnb-listing-discovery.yml';
export const RELEASE_WORKFLOW = '.github/workflows/managed-hotel-production-release.yml';

// These bytes were supplied by the independent preflight and runbook review.
// Never regenerate this table from the candidate when validating a release.
export const OPERATIONAL_HASHES = Object.freeze({
  'scripts/hotel-release-preflight/gate.mjs': 'f8d591113a4288255198bdd6eddce06c39f504d365df75995e019732537cc0fa',
  'scripts/hotel-release-preflight/collect-read-only.sql': 'e418b4afc53e152e03fccffdaf4ec77c19dfd2b202bee1b15b53f9c7f6934d6f',
  'scripts/hotel-release-preflight/gate.test.mjs': 'e269f4b8bfe733786090f820a691eece66e754b0e566dafe60f93bf4d7e24649',
  'scripts/hotel-release-preflight/manifest.json': 'c8344679cfab688a89dc78b96beadcad186381e6bcd26545471980f039b0aad6',
  'scripts/hotel-release-preflight/README.md': '764e03e539ca216121ded6489063287a6e2739f177a756ed97901f7983f00347',
  'docs/hotels/production-release-2026-11-30.md': '18cdd3b6e9b8c17d3b8cc30b7b37d51a0e9ddd1e92fb21fa006fdc17fc5a3326',
  [RELEASE_WORKFLOW]: '7ec5587a1532097072fd0a30ffbe8895b358bbb268a606ed1034d1b16c92bc6d',
});

export const CONTROLS = Object.freeze([
  'scripts/verify-managed-hotel-release-scope.mjs',
  'scripts/verify-managed-hotel-release-scope.test.mjs',
]);
export const RELEASE_CHANGES = Object.freeze({
  ...Object.fromEntries([...Object.keys(OPERATIONAL_HASHES), ...CONTROLS].map(path => [path, 'A'])),
  [OTA_WORKFLOW]: 'M',
});
export const RELEASE_PATHS = Object.freeze(Object.keys(RELEASE_CHANGES).sort());

// Only this literal insertion is allowed in the retained OTA workflow. Its
// other branches and every following functional certification step stay exact.
export const OTA_ORIGINAL_OPEN = '          if [ "${GITHUB_HEAD_REF:-}" = "feat/managed-hotel-setup-foundation" ]; then\n';
export const OTA_RELEASE_OPEN = [
  '          if [ "${GITHUB_BASE_REF:-}" = "release/cleaning-538-on-production-8e2e9274" ]; then',
  '            node --test scripts/verify-managed-hotel-release-scope.test.mjs',
  '            node scripts/verify-managed-hotel-release-scope.mjs',
  '          elif [ "${GITHUB_HEAD_REF:-}" = "feat/managed-hotel-setup-foundation" ]; then',
  '',
].join('\n');

export function expectedOtaWorkflow(snapshot) {
  assert.ok(Buffer.isBuffer(snapshot), 'Snapshot workflow must be raw bytes');
  const source = snapshot.toString('utf8');
  assert.equal(source.split(OTA_ORIGINAL_OPEN).length, 2, 'The reviewed OTA insertion point must be unique');
  return Buffer.from(source.replace(OTA_ORIGINAL_OPEN, OTA_RELEASE_OPEN));
}

export function validateReleaseEvent(event, env) {
  assert.equal(env.GITHUB_EVENT_NAME, 'pull_request', 'Only a pull_request event is permitted');
  assert.equal(env.GITHUB_REPOSITORY, REPOSITORY, 'Unexpected workflow repository');
  const pr = event?.pull_request;
  assert.equal(pr?.head?.repo?.full_name, REPOSITORY, 'Fork candidates are not permitted');
  assert.equal(pr?.base?.repo?.full_name, REPOSITORY, 'Unexpected base repository');
  assert.equal(pr?.base?.ref, BASE_REF, 'Unexpected release target');
  assert.equal(pr?.base?.sha, BASE, 'Production base changed; review the release again');
  assert.equal(typeof pr?.head?.sha, 'string', 'Missing candidate SHA');
  assert.match(pr.head.sha, /^[0-9a-f]{40}$/, 'Invalid candidate SHA');
  // The label selects a profile, but no branch name or PR number grants scope.
  return pr.head.sha;
}

function checkChanges(changes, expected, label) {
  assert.equal(new Set(changes.map(change => change.path)).size, changes.length, label + ': duplicate paths');
  assert.deepEqual(changes.map(change => change.path).sort(), Object.keys(expected).sort(), label + ': unexpected file scope');
  for (const { path, status } of changes) assert.equal(status, expected[path], label + ': unexpected change kind for ' + path);
}

export function verifyReleaseFiles({ changes, candidateFiles, snapshotWorkflow, modes }) {
  checkChanges(changes, RELEASE_CHANGES, 'Operational release');
  assert.deepEqual([...candidateFiles.keys()].sort(), RELEASE_PATHS, 'Incorrect operational file bytes');
  assert.deepEqual([...modes.keys()].sort(), RELEASE_PATHS, 'Incorrect operational tree entries');
  for (const path of RELEASE_PATHS) {
    assert.equal(modes.get(path), '100644', 'Unexpected file mode or symlink: ' + path);
    const content = candidateFiles.get(path);
    assert.ok(Buffer.isBuffer(content) && content.length, 'Missing or empty operational file: ' + path);
  }
  for (const [path, expected] of Object.entries(OPERATIONAL_HASHES)) {
    assert.match(expected, /^[0-9a-f]{64}$/, 'Operational content still requires independent review: ' + path);
    assert.equal(createHash('sha256').update(candidateFiles.get(path)).digest('hex'), expected, 'Reviewed operational content changed: ' + path);
  }
  assert.ok(candidateFiles.get(OTA_WORKFLOW).equals(expectedOtaWorkflow(snapshotWorkflow)), 'The OTA workflow changed outside its literal release hook');
}

export function verifyReleaseCheckout(git, candidate, env) {
  const text = (...args) => git(...args).toString('utf8').trim();
  assert.equal(text('merge-base', BASE, REVIEWED), BASE, 'Reviewed product must descend from the production base');
  assert.equal(text('rev-parse', REVIEWED + '^{tree}'), REVIEWED_TREE, 'Unexpected reviewed product tree');
  assert.equal(text('merge-base', REVIEWED, candidate), REVIEWED, 'Candidate must descend from the reviewed product');
  const head = text('rev-parse', 'HEAD');
  const tree = text('rev-parse', candidate + '^{tree}');
  assert.equal(tree, text('rev-parse', 'HEAD^{tree}'), 'Checkout does not execute the exact candidate tree');
  if (head !== candidate) {
    assert.equal(env.GITHUB_SHA, head, 'Unexpected checkout SHA');
    assert.deepEqual(text('rev-list', '--parents', '-n', '1', 'HEAD').split(' '), [head, BASE, candidate], 'Only the exact base/candidate GitHub merge checkout is permitted');
  }
}

export function inspectReleaseCandidate(git, event, env, workspaceRoot = process.cwd()) {
  const candidate = validateReleaseEvent(event, env);
  const text = (...args) => git(...args).toString('utf8').trim();
  verifyReleaseCheckout(git, candidate, env);
  git('diff', '--exit-code', candidate, 'HEAD', '--');
  git('diff', '--exit-code', 'HEAD', '--');
  git('diff', '--cached', '--exit-code', 'HEAD', '--');
  assert.equal(text('ls-files', '--others', '--exclude-standard'), '', 'Untracked files require review');

  // Bind the original 45-file hotel integration to the audited production
  // baseline. The additional release delta may not alter any product byte,
  // including shared auth, the combined schema or historical migrations.
  const snapshotChanges = parseChanges(git('diff', '--name-status', '--no-renames', '-z', BASE, REVIEWED, '--'));
  checkChanges(snapshotChanges, HOTEL_CHANGES, 'Reviewed production integration');
  const changes = parseChanges(git('diff', '--name-status', '--no-renames', '-z', REVIEWED, candidate, '--'));
  checkChanges(changes, RELEASE_CHANGES, 'Operational release');
  const modes = parseModes(git('ls-tree', '-r', '-z', candidate, '--', ...RELEASE_PATHS));
  const candidateFiles = new Map(RELEASE_PATHS.map(path => [path, git('show', candidate + ':' + path)]));
  verifyReleaseFiles({ changes, candidateFiles, modes, snapshotWorkflow: git('show', REVIEWED + ':' + OTA_WORKFLOW) });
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
  inspectReleaseCandidate(git, event, process.env);
  console.log('PASS exact production-preserving hotel product and reviewed operational release; functional suites and live metadata remain required.');
}

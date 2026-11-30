import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { EXPECTED_CHANGES as HOTEL_CHANGES } from './verify-managed-hotel-pr-scope.mjs';
import {
  REPOSITORY, BASE, BASE_REF, REVIEWED, REVIEWED_TREE,
  OTA_WORKFLOW, RELEASE_WORKFLOW, OPERATIONAL_HASHES, CONTROLS,
  RELEASE_CHANGES, RELEASE_PATHS, OTA_ORIGINAL_OPEN,
  expectedOtaWorkflow, validateReleaseEvent, verifyReleaseFiles,
  verifyReleaseCheckout, inspectReleaseCandidate,
} from './verify-managed-hotel-release-scope.mjs';

const candidate = 'a'.repeat(40), candidateTree = 'b'.repeat(40), merge = 'c'.repeat(40);
const environment = () => ({ GITHUB_EVENT_NAME: 'pull_request', GITHUB_REPOSITORY: REPOSITORY });
const event = () => ({ number: 540, pull_request: {
  head: { sha: candidate, ref: 'release/managed-hotel-on-production-06c89bf', repo: { full_name: REPOSITORY } },
  base: { sha: BASE, ref: BASE_REF, repo: { full_name: REPOSITORY } },
} });
const records = changes => Object.entries(changes).map(([path, status]) => ({ path, status }));
const nameStatus = changes => Buffer.from(changes.map(({ path, status }) => status + '\0' + path + '\0').join(''));

function fixture() {
  const snapshotWorkflow = execFileSync('git', ['show', REVIEWED + ':' + OTA_WORKFLOW]);
  return {
    changes: records(RELEASE_CHANGES), snapshotWorkflow,
    candidateFiles: new Map(RELEASE_PATHS.map(path => [path, readFileSync(new URL('../' + path, import.meta.url))])),
    modes: new Map(RELEASE_PATHS.map(path => [path, '100644'])),
  };
}

test('release permits only ten exact operational paths beyond the reviewed production product', () => {
  assert.equal(RELEASE_PATHS.length, 10);
  assert.equal(Object.keys(OPERATIONAL_HASHES).length, 7);
  assert.equal(CONTROLS.length, 2);
  verifyReleaseFiles(fixture());
});

test('a PR number or source branch label cannot grant product or operational scope', () => {
  const other = event(); other.number = 900; other.pull_request.head.ref = 'another-reviewed-label';
  assert.equal(validateReleaseEvent(other, environment()), candidate);
  const changed = fixture();
  changed.changes.push({ path: 'src/routes/auth.routes.ts', status: 'M' });
  assert.throws(() => verifyReleaseFiles(changed), /unexpected file scope/);
});

test('wrong production base or target, forks, other events and invalid SHA fail closed', () => {
  for (const mutate of [
    x => { x.event.pull_request.base.sha = 'd'.repeat(40); },
    x => { x.event.pull_request.base.ref = 'main'; },
    x => { x.event.pull_request.head.repo.full_name = 'fork/backend'; },
    x => { x.event.pull_request.base.repo.full_name = 'fork/backend'; },
    x => { x.event.pull_request.head.sha = 'HEAD'; },
    x => { delete x.event.pull_request; },
    x => { x.env.GITHUB_REPOSITORY = 'other/backend'; },
    x => { x.env.GITHUB_EVENT_NAME = 'workflow_dispatch'; },
    x => { x.env.GITHUB_EVENT_NAME = 'pull_request_target'; },
  ]) {
    const input = { event: event(), env: environment() }; mutate(input);
    assert.throws(() => validateReleaseEvent(input.event, input.env));
  }
});

test('every independently reviewed preflight, manifest, document and workflow hash rejects edits', () => {
  for (const path of Object.keys(OPERATIONAL_HASHES)) {
    const changed = fixture();
    changed.candidateFiles.set(path, Buffer.concat([changed.candidateFiles.get(path), Buffer.from('\nmodified')]));
    assert.throws(() => verifyReleaseFiles(changed), /Reviewed operational content changed/);
  }
});

test('schema, historical receipt migrations, old controls and future operational files cannot enter the delta', () => {
  for (const path of [
    'prisma/schema.prisma', 'prisma/auth.prisma', 'src/server.ts',
    'prisma/migrations/20261123013000_message_delivery_receipt_capture/migration.sql',
    'prisma/migrations/20261123014500_message_delivery_account_binding/migration.sql',
    'prisma/migrations/20261123130000_message_delivery_receipt_processing/migration.sql',
    'scripts/verify-managed-hotel-pr-scope.mjs',
    'scripts/hotel-release-preflight/future-operation.mjs',
    '.github/workflows/enterprise-auth-e8b-session-enforcement.yml',
  ]) {
    const changed = fixture(); changed.changes.push({ path, status: 'M' });
    assert.throws(() => verifyReleaseFiles(changed), /unexpected file scope/);
  }
});

test('missing, duplicate, renamed or wrongly typed operational paths are rejected', () => {
  for (const mutate of [
    x => { x.changes.pop(); },
    x => { x.changes.push({ ...x.changes[0] }); },
    x => { x.changes[0].status = 'M'; },
    x => { x.changes[0].path = 'other-file'; },
    x => { x.candidateFiles.delete(RELEASE_PATHS[0]); },
    x => { x.candidateFiles.set(CONTROLS[0], Buffer.alloc(0)); },
    x => { x.modes.set(OTA_WORKFLOW, '120000'); },
    x => { x.modes.set(RELEASE_WORKFLOW, '100755'); },
  ]) {
    const changed = fixture(); mutate(changed);
    assert.throws(() => verifyReleaseFiles(changed));
  }
});

test('OTA release hook preserves the entire prior workflow and still executes all later steps', () => {
  const original = fixture();
  assert.ok(original.candidateFiles.get(OTA_WORKFLOW).equals(expectedOtaWorkflow(original.snapshotWorkflow)));
  for (const mutate of [
    x => x.replace('node scripts/verify-managed-hotel-release-scope.mjs', 'true # disabled scope'),
    x => x.replace('Verify certified Channex core fingerprint', 'Altered certified step'),
    x => x + '\n# unreviewed workflow change\n',
  ]) {
    const changed = fixture();
    changed.candidateFiles.set(OTA_WORKFLOW, Buffer.from(mutate(changed.candidateFiles.get(OTA_WORKFLOW).toString())));
    assert.throws(() => verifyReleaseFiles(changed), /OTA workflow changed/);
  }
  assert.throws(() => expectedOtaWorkflow(Buffer.from(OTA_ORIGINAL_OPEN + OTA_ORIGINAL_OPEN)), /unique/);
});

function gitFixture() {
  const snapshot = fixture(), calls = [];
  const workspace = mkdtempSync(join(tmpdir(), 'hotel-release-scope-'));
  const tracked = new Map([...snapshot.candidateFiles,
    ['src/routes/auth.routes.ts', Buffer.from('reviewed authentication bytes\n')],
    ['prisma/schema.prisma', Buffer.from('reviewed combined production and hotel schema\n')],
    ['prisma/migrations/20261123014500_message_delivery_account_binding/migration.sql', Buffer.from('reviewed production migration\n')],
  ]);
  const ids = new Map(), blobs = new Map();
  for (const [path, content] of tracked) {
    mkdirSync(dirname(join(workspace, path)), { recursive: true });
    writeFileSync(join(workspace, path), content); chmodSync(join(workspace, path), 0o644);
    const oid = createHash('sha1').update('blob ' + content.length + '\0').update(content).digest('hex');
    ids.set(path, oid); blobs.set(oid, content);
  }
  const git = (...args) => {
    calls.push(args);
    if (args[0] === 'merge-base') return Buffer.from(args[1] + '\n');
    if (args[0] === 'rev-parse') {
      if (args[1] === 'HEAD') return Buffer.from(candidate + '\n');
      return Buffer.from((args[1] === REVIEWED + '^{tree}' ? REVIEWED_TREE : candidateTree) + '\n');
    }
    if (args[0] === 'show') {
      const colon = args[1].indexOf(':');
      return args[1].slice(0, colon) === REVIEWED ? snapshot.snapshotWorkflow : snapshot.candidateFiles.get(args[1].slice(colon + 1));
    }
    if (args[0] === 'diff' && args.includes('--name-status')) return nameStatus(args.includes(BASE) ? records(HOTEL_CHANGES) : snapshot.changes);
    if (args[0] === 'ls-tree') {
      const paths = args.includes('--') ? RELEASE_PATHS : [...tracked.keys()];
      return Buffer.from(paths.map(path => '100644 blob ' + ids.get(path) + '\t' + path + '\0').join(''));
    }
    if (args[0] === 'cat-file') return Buffer.concat(args.at(-1).toString().trim().split('\n').flatMap(oid => {
      const content = blobs.get(oid);
      return [Buffer.from(oid + ' blob ' + content.length + '\n'), content, Buffer.from('\n')];
    }));
    return Buffer.alloc(0);
  };
  return { git, calls, workspace, cleanup: () => rmSync(workspace, { recursive: true, force: true }) };
}

test('full candidate inspection binds product ancestry, all workspace blobs and operational files', () => {
  const { git, calls, workspace, cleanup } = gitFixture();
  try {
    inspectReleaseCandidate(git, event(), environment(), workspace);
    assert.ok(calls.some(args => args[0] === 'merge-base' && args[1] === REVIEWED && args[2] === candidate));
    assert.ok(calls.some(args => args[0] === 'cat-file' && args[1] === '--batch'));
    assert.ok(calls.some(args => args[0] === 'diff' && args[1] === '--cached'));
    assert.ok(calls.some(args => args[0] === 'diff' && args[1] === '--check'));
  } finally { cleanup(); }
});

test('GitHub merge checkout is permitted only with exact base/candidate parents and matching tree', () => {
  const { git, cleanup } = gitFixture();
  const mergedGit = (...args) => {
    if (args[0] === 'rev-parse' && args[1] === 'HEAD') return Buffer.from(merge);
    if (args[0] === 'rev-list') return Buffer.from([merge, BASE, candidate].join(' '));
    return git(...args);
  };
  try {
    verifyReleaseCheckout(mergedGit, candidate, { ...environment(), GITHUB_SHA: merge });
    assert.throws(() => verifyReleaseCheckout(mergedGit, candidate, { ...environment(), GITHUB_SHA: candidate }), /Unexpected checkout SHA/);
    assert.throws(() => verifyReleaseCheckout((...args) => args[0] === 'rev-list'
      ? Buffer.from([merge, candidate, BASE].join(' ')) : mergedGit(...args), candidate, { ...environment(), GITHUB_SHA: merge }), /exact base\/candidate/);
  } finally { cleanup(); }
});

test('wrong ancestry, snapshot/tree, dirty checkout and untracked additions fail before certification', () => {
  const overrides = [
    args => args[0] === 'merge-base' ? Buffer.from('d'.repeat(40)) : undefined,
    args => args[0] === 'rev-parse' && args[1] === REVIEWED + '^{tree}' ? Buffer.from('d'.repeat(40)) : undefined,
    args => args[0] === 'rev-parse' && args[1] === 'HEAD^{tree}' ? Buffer.from('d'.repeat(40)) : undefined,
    args => { if (args[0] === 'diff' && args[1] === '--exit-code' && args[2] === 'HEAD') throw Error('dirty checkout'); },
    args => { if (args[0] === 'diff' && args[1] === '--cached') throw Error('staged changes'); },
    args => args[0] === 'ls-files' ? Buffer.from('unreviewed.ts\n') : undefined,
  ];
  for (const override of overrides) {
    const { git, workspace, cleanup } = gitFixture();
    try {
      assert.throws(() => inspectReleaseCandidate((...args) => override(args) ?? git(...args), event(), environment(), workspace));
    } finally { cleanup(); }
  }
});

test('the release profile invokes full workspace verification even when Git diff reports clean', () => {
  for (const path of ['src/routes/auth.routes.ts', 'prisma/schema.prisma', 'prisma/migrations/20261123014500_message_delivery_account_binding/migration.sql']) {
    const { git, workspace, cleanup } = gitFixture();
    try {
      // The adapter deliberately reports clean diff/index; direct file reading
      // through the immutable helper must still catch this protected edit.
      writeFileSync(join(workspace, path), 'hidden unreviewed change\n');
      assert.throws(() => inspectReleaseCandidate(git, event(), environment(), workspace), /Tracked workspace bytes changed/);
    } finally { cleanup(); }
  }
});

test('CLI has no update, bless or bypass argument', () => {
  for (const arg of ['--update', '--bless', '--skip-scope']) {
    const result = spawnSync(process.execPath, [new URL('./verify-managed-hotel-release-scope.mjs', import.meta.url).pathname, arg], { encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /accepts no bypass or update arguments/);
  }
});

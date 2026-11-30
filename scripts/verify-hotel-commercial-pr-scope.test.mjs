import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseChanges } from './verify-managed-hotel-pr-scope.mjs';
import {
  REPOSITORY, BASE, BASE_REF, REVIEWED, REVIEWED_TREE, OTA_WORKFLOW,
  PRODUCT_CHANGES, CONTROLS, INTEGRATION_CHANGES, INTEGRATION_PATHS,
  OTA_ORIGINAL_OPEN, OTA_COMMERCIAL_HOOK, expectedOtaWorkflow,
  validateCommercialEvent, verifyCommercialFiles,
  verifyCommercialCheckout, inspectCommercialCandidate,
} from './verify-hotel-commercial-pr-scope.mjs';

const candidate = 'a'.repeat(40), candidateTree = 'b'.repeat(40), merge = 'c'.repeat(40);
const environment = () => ({ GITHUB_EVENT_NAME: 'pull_request', GITHUB_REPOSITORY: REPOSITORY });
const event = () => ({ number: 541, pull_request: {
  head: { sha: candidate, ref: 'feat/hotel-commercial-offers', repo: { full_name: REPOSITORY } },
  base: { sha: BASE, ref: BASE_REF, repo: { full_name: REPOSITORY } },
} });
const records = changes => Object.entries(changes).map(([path, status]) => ({ path, status }));
const nameStatus = changes => Buffer.from(changes.map(({ path, status }) => status + '\0' + path + '\0').join(''));
const snapshotWorkflow = execFileSync('git', ['show', REVIEWED + ':' + OTA_WORKFLOW]);

function fixture() {
  return {
    changes: records(INTEGRATION_CHANGES), snapshotWorkflow,
    candidateFiles: new Map(INTEGRATION_PATHS.map(path => [path, readFileSync(new URL('../' + path, import.meta.url))])),
    modes: new Map(INTEGRATION_PATHS.map(path => [path, '100644'])),
  };
}

test('the approved commercial commit, tree and 22-file product delta are fixed independently of the candidate', () => {
  assert.equal(BASE, '4b854ff0fd0af0e0e9f6eb1d8a1e391ef4714ecc');
  assert.equal(REVIEWED, '8f118c6db368e213d8bbd4c9d3ffd39378695e60');
  assert.equal(REVIEWED_TREE, '0200294bc22754e25784a488c06f8438d354253e');
  assert.equal(Object.keys(PRODUCT_CHANGES).length, 22);
  assert.equal(execFileSync('git', ['rev-parse', REVIEWED + '^{tree}'], { encoding: 'utf8' }).trim(), REVIEWED_TREE);
  assert.equal(execFileSync('git', ['merge-base', BASE, REVIEWED], { encoding: 'utf8' }).trim(), BASE);
  const actual = parseChanges(execFileSync('git', ['diff', '--name-status', '--no-renames', '-z', BASE, REVIEWED, '--']));
  assert.deepEqual(Object.fromEntries(actual.map(({ path, status }) => [path, status])), PRODUCT_CHANGES);
});

test('only the two new controls and literal OTA dispatch may extend the pinned product', () => {
  assert.equal(INTEGRATION_PATHS.length, 3);
  assert.equal(CONTROLS.length, 2);
  verifyCommercialFiles(fixture());
});

test('the PR number and source branch label do not approve product changes', () => {
  const other = event(); other.number = 999; other.pull_request.head.ref = 'another-reviewed-label';
  assert.equal(validateCommercialEvent(other, environment()), candidate);
  const changed = fixture(); changed.changes.push({ path: 'src/routes/auth.routes.ts', status: 'M' });
  assert.throws(() => verifyCommercialFiles(changed), /unexpected file scope/);
});

test('wrong target or base, fork repositories, non-PR events and invalid candidate SHAs fail closed', () => {
  for (const mutate of [
    x => { x.event.pull_request.base.sha = 'd'.repeat(40); },
    x => { x.event.pull_request.base.ref = 'main'; },
    x => { x.event.pull_request.head.repo.full_name = 'fork/backend'; },
    x => { x.event.pull_request.base.repo.full_name = 'fork/backend'; },
    x => { x.event.pull_request.head.sha = 'HEAD'; },
    x => { delete x.event.pull_request.head.sha; },
    x => { delete x.event.pull_request; },
    x => { x.env.GITHUB_REPOSITORY = 'other/backend'; },
    x => { x.env.GITHUB_EVENT_NAME = 'push'; },
    x => { x.env.GITHUB_EVENT_NAME = 'workflow_dispatch'; },
    x => { x.env.GITHUB_EVENT_NAME = 'pull_request_target'; },
  ]) {
    const input = { event: event(), env: environment() }; mutate(input);
    assert.throws(() => validateCommercialEvent(input.event, input.env));
  }
});

test('every product path, historical control, unrelated runtime and new control is excluded from the integration delta', () => {
  for (const path of [
    ...Object.keys(PRODUCT_CHANGES),
    'src/routes/auth.routes.ts', 'src/pms/channex-client.ts',
    'prisma/auth.prisma',
    'prisma/migrations/20261123014500_message_delivery_account_binding/migration.sql',
    'scripts/verify-managed-hotel-pr-scope.mjs',
    'scripts/verify-managed-hotel-pr-scope.test.mjs',
    'scripts/verify-managed-hotel-release-scope.mjs',
    'scripts/verify-managed-hotel-release-scope.test.mjs',
    'scripts/verify-future-scope.mjs',
    '.github/workflows/managed-hotel-production-release.yml',
    '.github/workflows/unreviewed-control.yml',
  ]) {
    const changed = fixture(); changed.changes.push({ path, status: 'M' });
    assert.throws(() => verifyCommercialFiles(changed), /unexpected file scope/, path);
  }
});

test('missing, duplicate, renamed, deleted, executable or symlink control paths are rejected', () => {
  for (const mutate of [
    x => { x.changes.pop(); },
    x => { x.changes.push({ ...x.changes[0] }); },
    x => { x.changes[0].status = 'M'; },
    x => { x.changes[0].status = 'R100'; },
    x => { x.changes[0].status = 'D'; },
    x => { x.changes[0].path = 'scripts/unreviewed-scope.mjs'; },
    x => { x.candidateFiles.delete(CONTROLS[0]); },
    x => { x.candidateFiles.set(CONTROLS[0], Buffer.alloc(0)); },
    x => { x.candidateFiles.set('extra-control.mjs', Buffer.from('unreviewed')); },
    x => { x.modes.delete(OTA_WORKFLOW); },
    x => { x.modes.set(OTA_WORKFLOW, '120000'); },
    x => { x.modes.set(CONTROLS[0], '100755'); },
    x => { x.modes.set(CONTROLS[1], '160000'); },
  ]) {
    const changed = fixture(); mutate(changed);
    assert.throws(() => verifyCommercialFiles(changed));
  }
  for (const raw of ['R100\0original\0renamed\0', 'D\0deleted\0', 'T\0changed-type\0', 'A\0']) {
    assert.throws(() => parseChanges(Buffer.from(raw)));
  }
});

test('the dispatch is a single insertion and cannot change an old guard or any subsequent OTA step', () => {
  const changedWorkflow = fixture().candidateFiles.get(OTA_WORKFLOW);
  assert.ok(changedWorkflow.equals(expectedOtaWorkflow(snapshotWorkflow)));
  assert.ok(Buffer.from(changedWorkflow.toString('utf8').replace(OTA_COMMERCIAL_HOOK, '')).equals(snapshotWorkflow));
  for (const mutate of [
    x => x.replace('node scripts/verify-hotel-commercial-pr-scope.mjs', 'true # disabled scope'),
    x => x.replace('node scripts/verify-managed-hotel-release-scope.mjs', 'true # disabled old guard'),
    x => x.replace('Verify certified Channex core fingerprint', 'Altered retained certification'),
    x => x.replace('node --test scripts/verify-hotel-commercial-pr-scope.test.mjs', 'exit 0'),
    x => x + '\n# extra unreviewed workflow change\n',
  ]) {
    const changed = fixture();
    const mutated = Buffer.from(mutate(changedWorkflow.toString('utf8')));
    assert.ok(!mutated.equals(changedWorkflow), 'The adversarial fixture must actually change the workflow');
    changed.candidateFiles.set(OTA_WORKFLOW, mutated);
    assert.throws(() => verifyCommercialFiles(changed), /OTA workflow changed/);
  }
  assert.throws(() => expectedOtaWorkflow(Buffer.from(OTA_ORIGINAL_OPEN + OTA_ORIGINAL_OPEN)), /unique/);
  assert.throws(() => expectedOtaWorkflow(Buffer.from('no insertion point')), /unique/);
});

function gitFixture() {
  const snapshot = fixture(), calls = [];
  const workspace = mkdtempSync(join(tmpdir(), 'hotel-commercial-scope-'));
  const tracked = new Map([...snapshot.candidateFiles,
    ['src/routes/auth.routes.ts', Buffer.from('reviewed authentication bytes\n')],
    ['src/services/hotel-commercial-stripe.service.ts', Buffer.from('reviewed commercial billing bytes\n')],
    ['prisma/schema.prisma', Buffer.from('reviewed combined production and hotel schema\n')],
    ['prisma/migrations/20261130180000_hotel_commercial_offers/migration.sql', Buffer.from('reviewed commercial migration\n')],
    ['scripts/verify-managed-hotel-release-scope.mjs', Buffer.from('frozen existing release guard\n')],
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
    if (args[0] === 'diff' && args.includes('--name-status')) return nameStatus(args.includes(BASE) ? records(PRODUCT_CHANGES) : snapshot.changes);
    if (args[0] === 'diff') return Buffer.alloc(0);
    if (args[0] === 'ls-files') return Buffer.alloc(0);
    if (args[0] === 'ls-tree') {
      const paths = args.includes('--') ? INTEGRATION_PATHS : [...tracked.keys()];
      return Buffer.from(paths.map(path => '100644 blob ' + ids.get(path) + '\t' + path + '\0').join(''));
    }
    if (args[0] === 'cat-file') return Buffer.concat(args.at(-1).toString().trim().split('\n').flatMap(oid => {
      const content = blobs.get(oid);
      return [Buffer.from(oid + ' blob ' + content.length + '\n'), content, Buffer.from('\n')];
    }));
    throw Error('Unexpected fixture command: ' + args[0]);
  };
  return { git, calls, workspace, cleanup: () => rmSync(workspace, { recursive: true, force: true }) };
}

test('full inspection checks pinned ancestry, declared product scope, the index and every tracked workspace blob', () => {
  const { git, calls, workspace, cleanup } = gitFixture();
  try {
    inspectCommercialCandidate(git, event(), environment(), workspace);
    assert.ok(calls.some(args => args[0] === 'merge-base' && args[1] === REVIEWED && args[2] === candidate));
    assert.ok(calls.some(args => args[0] === 'diff' && args.includes('--name-status') && args.includes(BASE) && args.includes(REVIEWED)));
    assert.ok(calls.some(args => args[0] === 'cat-file' && args[1] === '--batch'));
    assert.ok(calls.some(args => args[0] === 'diff' && args[1] === '--cached'));
    assert.ok(calls.some(args => args[0] === 'diff' && args[1] === '--check'));
  } finally { cleanup(); }
});

test('a merge checkout is valid only for the exact candidate tree and ordered base/candidate parents', () => {
  const { git, workspace, cleanup } = gitFixture();
  const mergedGit = (...args) => {
    if (args[0] === 'rev-parse' && args[1] === 'HEAD') return Buffer.from(merge);
    if (args[0] === 'rev-list') return Buffer.from([merge, BASE, candidate].join(' '));
    return git(...args);
  };
  const env = { ...environment(), GITHUB_SHA: merge };
  try {
    inspectCommercialCandidate(mergedGit, event(), env, workspace);
    assert.throws(() => verifyCommercialCheckout(mergedGit, candidate, { ...env, GITHUB_SHA: candidate }), /Unexpected checkout SHA/);
    for (const parents of [[merge, candidate, BASE], [merge, BASE, 'd'.repeat(40)], [merge, BASE, candidate, 'd'.repeat(40)]]) {
      assert.throws(() => verifyCommercialCheckout((...args) => args[0] === 'rev-list'
        ? Buffer.from(parents.join(' ')) : mergedGit(...args), candidate, env), /exact base\/candidate/);
    }
  } finally { cleanup(); }
});

test('wrong ancestry, substituted trees, product delta, index state or untracked files cannot pass inspection', () => {
  const overrides = [
    args => args[0] === 'merge-base' && args[1] === BASE ? Buffer.from('d'.repeat(40)) : undefined,
    args => args[0] === 'merge-base' && args[1] === REVIEWED ? Buffer.from('d'.repeat(40)) : undefined,
    args => args[0] === 'rev-parse' && args[1] === REVIEWED + '^{tree}' ? Buffer.from('d'.repeat(40)) : undefined,
    args => args[0] === 'rev-parse' && args[1] === 'HEAD^{tree}' ? Buffer.from('d'.repeat(40)) : undefined,
    args => args[0] === 'diff' && args.includes('--name-status') && args.includes(BASE)
      ? nameStatus([...records(PRODUCT_CHANGES), { path: 'src/pms/unreviewed.ts', status: 'A' }]) : undefined,
    args => args[0] === 'diff' && args.includes('--name-status') && args.includes(candidate)
      ? nameStatus([...records(INTEGRATION_CHANGES), { path: 'src/services/hotel-commercial.service.ts', status: 'M' }]) : undefined,
    args => { if (args[0] === 'diff' && args[1] === '--exit-code' && args[2] === candidate) throw Error('candidate checkout mismatch'); },
    args => { if (args[0] === 'diff' && args[1] === '--exit-code' && args[2] === 'HEAD') throw Error('dirty checkout'); },
    args => { if (args[0] === 'diff' && args[1] === '--cached') throw Error('staged changes'); },
    args => args[0] === 'ls-files' ? Buffer.from('unreviewed-control.mjs\n') : undefined,
  ];
  for (const override of overrides) {
    const { git, workspace, cleanup } = gitFixture();
    try {
      assert.throws(() => inspectCommercialCandidate((...args) => override(args) ?? git(...args), event(), environment(), workspace));
    } finally { cleanup(); }
  }
});

test('hidden workspace edits fail even if Git reports a clean index and diff', () => {
  for (const path of [
    'src/routes/auth.routes.ts', 'src/services/hotel-commercial-stripe.service.ts',
    'prisma/schema.prisma', 'scripts/verify-managed-hotel-release-scope.mjs',
    'prisma/migrations/20261130180000_hotel_commercial_offers/migration.sql',
    ...CONTROLS,
  ]) {
    const { git, workspace, cleanup } = gitFixture();
    try {
      writeFileSync(join(workspace, path), 'hidden unreviewed change\n');
      assert.throws(() => inspectCommercialCandidate(git, event(), environment(), workspace), /Tracked workspace bytes changed/);
    } finally { cleanup(); }
  }
});

test('workspace executable bits, file symlinks and directory symlinks cannot hide behind Git index flags', () => {
  for (const mutate of [
    workspace => chmodSync(join(workspace, 'prisma/schema.prisma'), 0o755),
    workspace => {
      const path = join(workspace, 'prisma/schema.prisma');
      const content = readFileSync(path); rmSync(path); writeFileSync(join(workspace, 'schema-target'), content);
      symlinkSync('../schema-target', path);
    },
    workspace => {
      rmSync(join(workspace, 'src/routes'), { recursive: true });
      mkdirSync(join(workspace, 'replacement-routes'));
      writeFileSync(join(workspace, 'replacement-routes/auth.routes.ts'), 'reviewed authentication bytes\n');
      symlinkSync('../replacement-routes', join(workspace, 'src/routes'));
    },
  ]) {
    const { git, workspace, cleanup } = gitFixture();
    try {
      mutate(workspace);
      assert.throws(() => inspectCommercialCandidate(git, event(), environment(), workspace), /Tracked workspace file (mode|type) changed|Tracked parent is not a real directory/);
    } finally { cleanup(); }
  }
});

test('CLI accepts no skip, update, bless or alternative snapshot argument', () => {
  for (const arg of ['--update', '--bless', '--skip-scope', '--reviewed=HEAD']) {
    const result = spawnSync(process.execPath, [new URL('./verify-hotel-commercial-pr-scope.mjs', import.meta.url).pathname, arg], { encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /accepts no bypass or update arguments/);
  }
});

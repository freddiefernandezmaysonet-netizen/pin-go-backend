import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  BASE, REVIEWED, REPOSITORY, REVIEWED_CHANGES, INTEGRATION_HASHES,
  CONTROLS, EXPECTED_CHANGES, EXPECTED_PATHS, validateEvent,
  parseChanges, parseModes, verifySnapshot, verifyTrackedWorkspace, inspectCandidate,
} from './verify-managed-hotel-pr-scope.mjs';

const candidate = 'a'.repeat(40), tree = 'b'.repeat(40);
const environment = () => ({ GITHUB_EVENT_NAME: 'pull_request', GITHUB_REPOSITORY: REPOSITORY });
const event = () => ({
  number: 539,
  pull_request: {
    head: { sha: candidate, ref: 'feat/managed-hotel-setup-foundation', repo: { full_name: REPOSITORY } },
    base: { sha: BASE, ref: 'main', repo: { full_name: REPOSITORY } },
  },
});
const records = changes => Object.entries(changes).map(([path, status]) => ({ path, status }));
const nameStatus = changes => Buffer.from(changes.map(({ path, status }) => status + '\0' + path + '\0').join(''));

function fixture() {
  const reviewedFiles = new Map(Object.keys(REVIEWED_CHANGES).map(path => [path, Buffer.from('reviewed bytes: ' + path)]));
  const candidateFiles = new Map(reviewedFiles);
  for (const path of Object.keys(INTEGRATION_HASHES)) {
    candidateFiles.set(path, readFileSync(new URL('../' + path, import.meta.url)));
  }
  for (const path of CONTROLS) candidateFiles.set(path, Buffer.from('// verifier control code fixture\n'));
  return {
    changes: records(EXPECTED_CHANGES), candidateFiles, reviewedFiles,
    modes: new Map(EXPECTED_PATHS.map(path => [path, '100644'])),
  };
}

test('exact reviewed product and pinned corrections/workflows pass', () => {
  assert.equal(Object.keys(REVIEWED_CHANGES).length, 29);
  assert.equal(Object.keys(INTEGRATION_HASHES).length, 14);
  assert.equal(EXPECTED_PATHS.length, 45);
  verifySnapshot(fixture());
});

test('scope is content-bound rather than granted by a PR number or branch label', () => {
  const otherLabel = event();
  otherLabel.number = 900;
  otherLabel.pull_request.head.ref = 'another-label-with-the-same-reviewed-content';
  assert.equal(validateEvent(otherLabel, environment()), candidate);
  const altered = fixture();
  altered.candidateFiles.set('src/routes/auth.routes.ts', Buffer.from('unreviewed authentication'));
  assert.throws(() => verifySnapshot(altered), /Reviewed product content changed/);
});

test('forks, other repositories, changed base, wrong target and non-PR events fail', () => {
  for (const mutate of [
    x => { x.event.pull_request.head.repo.full_name = 'fork/backend'; },
    x => { x.event.pull_request.base.repo.full_name = 'fork/backend'; },
    x => { x.event.pull_request.base.ref = 'release'; },
    x => { x.event.pull_request.base.sha = 'c'.repeat(40); },
    x => { x.event.pull_request.head.sha = 'HEAD'; },
    x => { delete x.event.pull_request; },
    x => { x.env.GITHUB_REPOSITORY = 'other/backend'; },
    x => { x.env.GITHUB_EVENT_NAME = 'workflow_dispatch'; },
    x => { x.env.GITHUB_EVENT_NAME = 'pull_request_target'; },
  ]) {
    const input = { event: event(), env: environment() };
    mutate(input);
    assert.throws(() => validateEvent(input.event, input.env));
  }
});

test('extra files cannot enter the candidate, including auth/provider or old/new migrations', () => {
  for (const path of [
    'src/lib/auth.ts', 'src/middleware/requireAuth.ts', 'src/auth/mfa-core.ts',
    'src/pms/adapters/channex.adapter.ts', 'src/distribution/unreviewed.ts',
    'prisma/auth.prisma', 'prisma/migrations/old/migration.sql',
    'prisma/migrations/new/migration.sql', 'unexpected.md',
  ]) {
    const input = fixture();
    input.changes.push({ path, status: 'M' });
    assert.throws(() => verifySnapshot(input), /unexpected file scope/);
  }
});

test('missing, renamed, deleted, duplicate paths and incorrect change kinds fail', () => {
  for (const mutate of [
    x => { x.changes.pop(); },
    x => { x.changes[0].path = 'renamed.yml'; },
    x => { x.changes[0].status = 'D'; },
    x => { x.changes[0].status = 'R100'; },
    x => { x.changes.push({ ...x.changes[0] }); },
    x => { x.changes[0].status = 'M'; },
    x => { x.candidateFiles.delete(EXPECTED_PATHS[0]); },
  ]) {
    const input = fixture();
    mutate(input);
    assert.throws(() => verifySnapshot(input));
  }
});

test('every reviewed product byte is preserved, including shared auth/server/schema and both SQL files', () => {
  for (const path of Object.keys(REVIEWED_CHANGES)) {
    const input = fixture();
    input.candidateFiles.set(path, Buffer.concat([input.candidateFiles.get(path), Buffer.from('\nextra change')]));
    assert.throws(() => verifySnapshot(input), /Reviewed product content changed/);
  }
});

test('all correction and full-workflow fingerprints reject edits, including content inside hooks', () => {
  for (const path of Object.keys(INTEGRATION_HASHES)) {
    const input = fixture();
    input.candidateFiles.set(path, Buffer.concat([input.candidateFiles.get(path), Buffer.from('\n# unreviewed')]));
    assert.throws(() => verifySnapshot(input), /Reviewed integration content changed/);
  }
  for (const path of [
    '.github/workflows/enterprise-auth-e8b-session-enforcement.yml',
    '.github/workflows/ota-initial-distribution-enablement.yml',
  ]) {
    const input = fixture();
    input.candidateFiles.set(path, Buffer.from(input.candidateFiles.get(path).toString().replace(
      'node scripts/verify-managed-hotel-pr-scope.mjs', 'true # disabled verifier',
    )));
    assert.throws(() => verifySnapshot(input), /Reviewed integration content changed/);
  }
});

test('symlinks, executable modes, submodules and missing tree entries fail', () => {
  for (const mode of ['120000', '100755', '160000', '040000']) {
    const input = fixture();
    input.modes.set('src/server.ts', mode);
    assert.throws(() => verifySnapshot(input), /Unexpected file mode/);
  }
  const input = fixture();
  input.modes.delete('src/server.ts');
  assert.throws(() => verifySnapshot(input), /tree entries/);
  assert.throws(() => parseModes(Buffer.from('160000 commit ' + candidate + '\tlinked-module\0')), /regular file blobs/);
});

test('NUL-delimited Git records preserve exact paths and reject rename/deletion records', () => {
  assert.deepEqual(parseChanges(Buffer.from('A\0a path.ts\0M\0second.ts\0')), [
    { status: 'A', path: 'a path.ts' }, { status: 'M', path: 'second.ts' },
  ]);
  for (const raw of ['D\0old.ts\0', 'R100\0old.ts\0new.ts\0', 'M\0']) {
    assert.throws(() => parseChanges(Buffer.from(raw)));
  }
});

function gitFixture() {
  const snapshot = fixture(), calls = [];
  const workspace = mkdtempSync(join(tmpdir(), 'hotel-scope-workspace-'));
  const tracked = new Map([...snapshot.candidateFiles, ['src/lib/auth.ts', Buffer.from('protected authentication bytes\n')]]);
  const objects = new Map(), ids = new Map();
  for (const [path, content] of tracked) {
    mkdirSync(dirname(join(workspace, path)), { recursive: true });
    writeFileSync(join(workspace, path), content);
    chmodSync(join(workspace, path), 0o644);
    const oid = createHash('sha1').update('blob ' + content.length + '\0').update(content).digest('hex');
    objects.set(oid, content);
    ids.set(path, oid);
  }
  const git = (...args) => {
    calls.push(args);
    if (args[0] === 'merge-base') return Buffer.from(args[1] + '\n');
    if (args[0] === 'rev-parse') return Buffer.from(tree + '\n');
    if (args[0] === 'show') {
      const separator = args[1].indexOf(':');
      const ref = args[1].slice(0, separator), path = args[1].slice(separator + 1);
      return ref === REVIEWED ? snapshot.reviewedFiles.get(path) : snapshot.candidateFiles.get(path);
    }
    if (args[0] === 'ls-tree') {
      const paths = args.includes('--') ? EXPECTED_PATHS : [...tracked.keys()];
      return Buffer.from(paths.map(path => '100644 blob ' + ids.get(path) + '\t' + path + '\0').join(''));
    }
    if (args[0] === 'cat-file') {
      return Buffer.concat(args.at(-1).toString().trim().split('\n').flatMap(oid => {
        const content = objects.get(oid);
        return [Buffer.from(oid + ' blob ' + content.length + '\n'), content, Buffer.from('\n')];
      }));
    }
    if (args[0] === 'diff' && args.includes('--name-status')) {
      return nameStatus(args.includes(REVIEWED) ? records(REVIEWED_CHANGES) : snapshot.changes);
    }
    return Buffer.from('');
  };
  return { git, calls, snapshot, workspace, cleanup: () => rmSync(workspace, { recursive: true, force: true }) };
}

test('candidate inspection accepts an identical-tree merge and binds ancestry, working tree and whitespace', () => {
  const { git, calls, workspace, cleanup } = gitFixture();
  try {
    inspectCandidate(git, event(), environment(), workspace);
    assert.ok(calls.some(args => args[0] === 'rev-parse' && args[1] === candidate + '^{tree}'));
    assert.ok(calls.some(args => args[0] === 'rev-parse' && args[1] === 'HEAD^{tree}'));
    assert.ok(calls.some(args => args[0] === 'merge-base' && args[1] === REVIEWED));
    assert.ok(calls.some(args => args[0] === 'diff' && args[1] === '--cached'));
    assert.ok(calls.some(args => args[0] === 'cat-file' && args[1] === '--batch'));
    assert.ok(calls.some(args => args[0] === 'diff' && args[1] === '--check'));
  } finally { cleanup(); }
});

test('wrong ancestry/tree, dirty/staged/untracked checkout and unexpected candidate paths fail', () => {
  const cases = [
    args => args[0] === 'merge-base' ? Buffer.from('c'.repeat(40)) : undefined,
    args => args[0] === 'rev-parse' && args[1] === 'HEAD^{tree}' ? Buffer.from('c'.repeat(40)) : undefined,
    args => { if (args[0] === 'diff' && args[1] === '--exit-code' && args[2] === 'HEAD') throw Error('dirty checkout'); },
    args => { if (args[0] === 'diff' && args[1] === '--cached') throw Error('staged change'); },
    args => args[0] === 'ls-files' ? Buffer.from('src/extra.ts\n') : undefined,
    args => args[0] === 'diff' && args.includes('--name-status') && args.includes(candidate)
      ? nameStatus([...records(EXPECTED_CHANGES), { path: 'src/lib/auth.ts', status: 'M' }]) : undefined,
  ];
  for (const override of cases) {
    const { git, workspace, cleanup } = gitFixture();
    try {
      assert.throws(() => inspectCandidate((...args) => override(args) ?? git(...args), event(), environment(), workspace));
    } finally { cleanup(); }
  }
});

test('direct workspace verification rejects protected content and modes outside the candidate delta', () => {
  for (const mutate of [
    path => writeFileSync(path, 'changed protected auth bytes\n'),
    path => chmodSync(path, 0o755),
    path => rmSync(path),
  ]) {
    const { git, workspace, cleanup } = gitFixture();
    try {
      mutate(join(workspace, 'src/lib/auth.ts'));
      assert.throws(() => inspectCandidate(git, event(), environment(), workspace));
    } finally { cleanup(); }
  }
});

test('real Git assume-unchanged and skip-worktree cannot hide protected workspace edits', () => {
  for (const flag of ['--assume-unchanged', '--skip-worktree']) {
    // This is an isolated repository and index. No commits or changes to the
    // project repository/index are needed to reproduce the Git flag behavior.
    const workspace = mkdtempSync(join(tmpdir(), 'hotel-scope-index-'));
    const git = (...args) => {
      const input = Buffer.isBuffer(args.at(-1)) ? args.pop() : undefined;
      return execFileSync('git', args, { cwd: workspace, input, maxBuffer: 1024 * 1024 });
    };
    try {
      git('init', '--quiet');
      mkdirSync(join(workspace, 'src/lib'), { recursive: true });
      writeFileSync(join(workspace, 'src/lib/auth.ts'), 'original protected authentication\n');
      writeFileSync(join(workspace, 'tracked.txt'), 'another tracked file\n');
      git('add', '--', 'src/lib/auth.ts', 'tracked.txt');
      const treeId = git('write-tree').toString().trim();
      verifyTrackedWorkspace(git, treeId, workspace);
      git('update-index', flag, '--', 'src/lib/auth.ts');
      writeFileSync(join(workspace, 'src/lib/auth.ts'), 'hidden unreviewed authentication\n');
      // Demonstrate the old evidence still looks clean for both real flags.
      assert.equal(git('diff', '--exit-code', treeId, '--').length, 0);
      assert.equal(git('diff', '--cached', '--exit-code', treeId, '--').length, 0);
      assert.equal(git('ls-files', '--others', '--exclude-standard').length, 0);
      assert.throws(() => verifyTrackedWorkspace(git, treeId, workspace), /Tracked workspace bytes changed: src\/lib\/auth.ts/);
    } finally { rmSync(workspace, { recursive: true, force: true }); }
  }
});

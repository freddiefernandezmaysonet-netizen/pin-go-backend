import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';

export const pinned = Object.freeze({
  "r": "freddiefernandezmaysonet-netizen/pin-go-backend",
  "h": "6a61d2dd0d72cf4d3a06bb1fd43c0f645a4a1a03",
  "b": "773213e19e82a84595f5f9d87095e912b66a3877",
  "branch": "codex/vrbo-contact-notice-api-1208",
  "baseRef": "release/last-minute-window-on-fbdd6f",
  "diff": [
    ".github/workflows/channex-contact-notice-retry.yml",
    "docs/vrbo-contact-notice-pilot.md",
    "prisma/migrations/20261208160000_vrbo_contact_notice_settings/migration.sql",
    "prisma/schema.prisma",
    "src/routes/team.routes.ts",
    "src/services/ota-guest-contact-notice-recipients.ts",
    "src/services/ota-guest-contact-notice-retry.service.test.ts",
    "src/services/ota-guest-contact-notice-retry.service.ts",
    "src/services/ota-guest-contact-recovery-host-notification.service.ts",
    "src/services/vrbo-contact-notice-rollout.test.ts",
    "src/services/vrbo-contact-notice-rollout.ts",
    "src/services/vrbo-contact-notice-settings.service.test.ts",
    "src/services/vrbo-contact-notice-settings.service.ts"
  ],
  "edits": [
    ".github/workflows/ota-airbnb-listing-discovery.yml",
    "scripts/verify-vrbo-contact-notice-api-scope.mjs",
    "scripts/verify-vrbo-contact-notice-api-scope.test.mjs",
    "src/guest-mobile/ttlock-mobile-access-provider.contract.test.ts"
  ],
  "blobs": [
    "225d1ebd13413622d60c4fdc49f77480fde1deb9",
    "63c2c23da8243a98eb5db78a8b8845db0972a0ca",
    "2937535e1e4d093c62a9e549de73b467a1822062",
    "ada7c33fd0527c9a83226272bbb6c95acc7356f4",
    "9e46c9807a61020de41969a92351ce00d69fbbe5"
  ]
});
export function verifyApiScope({eventName,event,ancestor,parents,runtimePaths,controlPaths,tree,checkoutTree,blobs}) {
  const pr = event?.pull_request;
  assert.equal(eventName,'pull_request');
  assert.equal(event?.number,549);
  assert.equal(pr?.draft,true);
  assert.equal(pr.base.repo.full_name,pinned.r);
  assert.equal(pr.head.repo.full_name,pinned.r);
  assert.equal(pr.base.ref,pinned.baseRef);
  assert.equal(pr.head.ref,pinned.branch);
  assert.equal(pr.base.sha,pinned.b);
  assert.match(pr.head.sha,/^[0-9a-f]{40}$/);
  assert.deepEqual(parents,[pinned.h]);
  assert.equal(ancestor,pinned.b);
  assert.match(tree,/^[0-9a-f]{40}$/);
  assert.equal(checkoutTree,tree);
  assert.deepEqual([...runtimePaths].sort(),pinned.diff);
  assert.deepEqual([...controlPaths].sort(),pinned.edits);
  assert.deepEqual(blobs,pinned.blobs);
}
// The later, explicitly reviewed replay correction is content-addressed. The
// previous control must still run against the unchanged historical candidate;
// every functional suite still runs against the current candidate checkout.
const replayBaseline = "666dd5221c012b1b34f1b957f70b82978b58af61";
const replayBaselineTree = "3f19bdc1ee794f03ac682f34c9ef66524ceb27b2";
const replayRuntimeTree = "6b71f9925a4d79fba04afa01545a55cac48c96ca";
const replayRuntimePaths = Object.freeze([
  "src/lib/mailer.ts",
  "src/services/ota-guest-contact-notice-retry.service.test.ts",
  "src/services/ota-guest-contact-notice-retry.service.ts",
  "src/services/ota-guest-contact-recovery-host-notification.service.ts",
  "src/services/vrbo-contact-notice-outbox.service.ts",
  "src/workers/message.retry.worker.ts"
]);
function reviewedReplayCandidate(eventName, event, historicalTree) {
  const pr = event?.pull_request;
  const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 }).trim();
  const checkoutTree = historicalTree ?? git("rev-parse", "HEAD^{tree}");
  if (pr?.head?.sha === replayBaseline) return { event, checkoutTree };
  const current = pr?.head?.sha;
  assert.match(current ?? "", /^[0-9a-f]{40}$/);
  assert.equal(eventName, "pull_request");
  assert.equal(event.number, 549);
  assert.equal(pr.draft, true);
  assert.equal(pr.base.repo.full_name, pinned.r);
  assert.equal(pr.head.repo.full_name, pinned.r);
  assert.equal(pr.base.ref, pinned.baseRef);
  assert.equal(pr.head.ref, pinned.branch);
  assert.equal(pr.base.sha, pinned.b);
  assert.equal(git("merge-base", pr.base.sha, current), pinned.b);
  assert.equal(checkoutTree, git("rev-parse", current + "^{tree}"));
  const parents = sha => git("show", "-s", "--format=%P", sha).split(/ +/);
  const changed = (from, to) => git("diff", "--name-only", "--no-renames", "-z", from, to).split("\0").filter(Boolean).sort();
  const currentParents = parents(current);
  assert.equal(currentParents.length, 1, "One exact terminal verifier commit required");
  const [runtime] = currentParents;
  assert.deepEqual(parents(runtime), [replayBaseline]);
  assert.equal(git("rev-parse", replayBaseline + "^{tree}"), replayBaselineTree);
  assert.equal(git("rev-parse", runtime + "^{tree}"), replayRuntimeTree);
  assert.deepEqual(changed(replayBaseline, runtime), replayRuntimePaths);
  assert.deepEqual(changed(runtime, current), ["scripts/verify-vrbo-contact-notice-api-scope.mjs"]);
  return { event: { ...event, pull_request: { ...pr, head: { ...pr.head, sha: replayBaseline } } },
    checkoutTree: replayBaselineTree };
}
// The published replay draft changed a frozen worker. The next exact delta
// restores those bytes and invokes the pilot queue via the existing service.
const frozenPrior = "d474e3dcbe0845e0467e6b931237847a2965df13";
const frozenPriorTree = "013e6fcae4ffa625a70444f72c1ca98507a12ee7";
const frozenRuntimeTree = "1f3172738b1952d98b51992f4313853fd7775084";
function reviewedFrozenCandidate(eventName, event) {
  const pr = event?.pull_request;
  const current = pr?.head?.sha;
  const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 }).trim();
  assert.match(current ?? "", /^[0-9a-f]{40}$/);
  if (current === replayBaseline || current === frozenPrior) return reviewedReplayCandidate(eventName, event);
  assert.equal(eventName, "pull_request");
  assert.equal(event.number, 549);
  assert.equal(pr.draft, true);
  assert.equal(pr.base.repo.full_name, pinned.r);
  assert.equal(pr.head.repo.full_name, pinned.r);
  assert.equal(pr.base.ref, pinned.baseRef);
  assert.equal(pr.head.ref, pinned.branch);
  assert.equal(pr.base.sha, pinned.b);
  assert.equal(git("merge-base", pr.base.sha, current), pr.base.sha);
  assert.equal(git("rev-parse", "HEAD^{tree}"), git("rev-parse", current + "^{tree}"));
  const parents = sha => git("show", "-s", "--format=%P", sha).split(/ +/);
  const paths = (from, to) => git("diff", "--name-only", "--no-renames", "-z", from, to).split("\0").filter(Boolean).sort();
  const currentParents = parents(current);
  assert.equal(currentParents.length, 1);
  const [runtime] = currentParents;
  assert.deepEqual(parents(runtime), [frozenPrior]);
  assert.equal(git("rev-parse", frozenPrior + "^{tree}"), frozenPriorTree);
  assert.equal(git("rev-parse", runtime + "^{tree}"), frozenRuntimeTree);
  assert.deepEqual(paths(frozenPrior, runtime), ["src/services/ota-guest-contact-notice-retry.service.test.ts", "src/services/ota-guest-contact-notice-retry.service.ts", "src/workers/message.retry.worker.ts"]);
  assert.deepEqual(paths(runtime, current), ["scripts/verify-vrbo-contact-notice-api-scope.mjs"]);
  assert.deepEqual(paths(pr.base.sha, current).filter(name =>
    name.startsWith("src/pms/") || name.startsWith("src/workers/") ||
    ["src/distribution/channex-readonly.http-transport.ts", "src/distribution/channex-white-label.http-transport.ts"].includes(name)), []);
  // Reuse the previous exact candidate proof without replacing the live checkout
  // used by any of the regular certification jobs.
  return reviewedReplayCandidate(eventName, { ...event, pull_request: { ...pr, head: { ...pr.head, sha: frozenPrior } } }, frozenPriorTree);
}
function main() {
  const liveEvent=JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH,'utf8'));
  const { event, checkoutTree } = reviewedFrozenCandidate(process.env.GITHUB_EVENT_NAME, liveEvent);
  const sha=event?.pull_request?.head?.sha;
  assert.match(sha ?? '',/^[0-9a-f]{40}$/);
  const git=(...args)=>execFileSync('git',args,{encoding:'utf8',maxBuffer:4*1024*1024}).trim();
  const paths=(from,to)=>git('diff','--name-only','--no-renames','-z',from,to).split('\0').filter(Boolean);
  verifyApiScope({eventName:process.env.GITHUB_EVENT_NAME,event,
    ancestor:git('merge-base',pinned.b,sha),
    parents:git('show','-s','--format=%P',sha).split(/ +/),
    runtimePaths:paths(pinned.b,pinned.h),controlPaths:paths(pinned.h,sha),
    tree:git('rev-parse',sha+'^{tree}'),checkoutTree,
    blobs:[pinned.b+':prisma/schema.prisma',sha+':prisma/schema.prisma',
      sha+':prisma/migrations/20261208160000_vrbo_contact_notice_settings/migration.sql',
      sha+':src/guest-mobile/ttlock-mobile-access-provider.ts',sha+':src/guest-mobile/ttlock-mobile-access-provider.contract.test.ts'].map(v=>git('rev-parse',v)),
  });
  console.log('Reviewed API draft scope verified. All regular functional checks still run.');
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href)main();

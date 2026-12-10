import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// Review-only control for one exact candidate. No required workflow calls it.
// A changed base or head requires a fresh review, not looser matching.
const approved = Object.freeze({
  "repository": "freddiefernandezmaysonet-netizen/pin-go-backend",
  "number": 550,
  "baseRef": "main",
  "baseSha": "da4df14b9fa0c1cf3e692ef18b03b100058abdbf",
  "headRef": "codex/vrbo-contact-notice-workers-1208",
  "headSha": "ad986c9c47584ae30b6c26fef7fcdf697a9e657a"
});
const paths = Object.freeze([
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
]);
const expectedBlobs = Object.freeze({
  "baseSchema": "d7c2695a89f68abc7683b5c1c9f70daef21f874f",
  "headSchema": "65a614bbb5fb59e11e8248bad6e8b120b049a9ff",
  "migration": "2937535e1e4d093c62a9e549de73b467a1822062"
});
const schemaPath = "prisma/schema.prisma";
const migrationPath = "prisma/migrations/20261208160000_vrbo_contact_notice_settings/migration.sql";

export function gitBlobId(contents) {
  const bytes = Buffer.from(contents);
  return createHash("sha1")
    .update("blob " + bytes.length + "\0")
    .update(bytes)
    .digest("hex");
}

export function verifyReviewedMetadata({ eventName, event, mergeBase, changedPaths }) {
  assert.equal(eventName, "pull_request", "Requires a pull request event");
  const pr = event?.pull_request;
  assert.equal(event?.number, approved.number, "Only the reviewed PR");
  assert.equal(pr?.base?.repo?.full_name, approved.repository, "Wrong base repository");
  assert.equal(pr?.head?.repo?.full_name, approved.repository, "Wrong head repository");
  assert.equal(pr?.base?.ref, approved.baseRef, "Wrong target branch");
  assert.equal(pr?.base?.sha, approved.baseSha, "Base moved; re-review required");
  assert.equal(pr?.head?.ref, approved.headRef, "Wrong source branch");
  assert.equal(pr?.head?.sha, approved.headSha, "Candidate moved; re-review required");
  assert.equal(mergeBase, approved.baseSha, "Base is not the reviewed ancestor");
  assert.deepEqual([...changedPaths].sort(), [...paths], "Exact reviewed paths only");
}

export function verifyReviewedContents({ baseSchema, headSchema, migration }) {
  assert.equal(gitBlobId(baseSchema), expectedBlobs.baseSchema, "Wrong baseline Prisma schema");
  assert.equal(gitBlobId(headSchema), expectedBlobs.headSchema, "Unexpected Prisma schema");
  assert.equal(gitBlobId(migration), expectedBlobs.migration, "Unexpected migration SQL");
}

export function reviewedApiEvidence({ eventName, review, candidate }) {
  assert.equal(eventName, "pull_request");
  assert.equal(review.number, 553, "Requires the draft review PR");
  assert.equal(review.pull_request?.draft, true, "Requires the draft review PR");
  assert.equal(review.pull_request?.base?.repo?.full_name, approved.repository);
  assert.equal(review.pull_request?.base?.ref, approved.baseRef);
  assert.equal(review.pull_request?.base?.sha, approved.baseSha, "Review base moved; re-review required");
  assert.equal(review.pull_request?.head?.repo?.full_name, approved.repository);
  assert.equal(review.pull_request?.head?.ref, "codex/vrbo-contact-notice-scope-review-1209");
  assert.equal(candidate.state, "open", "Reviewed candidate must be open");
  assert.equal(candidate.draft, true, "Reviewed candidate must remain a draft");
  return { number: candidate.number, pull_request: candidate };
}


const reviewedControlPaths = Object.freeze([
  ".github/workflows/ota-airbnb-listing-discovery.yml",
  ".github/workflows/sales-voice-crm-foundation-v1.yml",
  ".github/workflows/sales-voice-main-integration-certification.yml",
  ".github/workflows/sales-voice-recovery-lease-certification.yml",
  "scripts/verify-vrbo-contact-notice-constraint.sql",
  "scripts/verify-vrbo-contact-notice-scope.mjs",
  "scripts/verify-vrbo-contact-notice-scope.test.mjs"
]);

// This content-addressed tree is the first official-patch run (44/46), not a mutable branch.
const firstControlsTree = "89b2b5f13eb7d4dddf5c374c1708158b494dbe19";
const followUpControlPaths = Object.freeze([
  ".github/workflows/ota-initial-distribution-enablement.yml",
  ".github/workflows/sales-voice-live-sip-mount-v1.yml",
  "scripts/verify-vrbo-contact-notice-scope.mjs",
  "scripts/verify-vrbo-contact-notice-scope.test.mjs"
]);

export function verifyOfficialCandidate({ eventName, event, reviewedParents, reviewedMergeBase, checkoutTree, candidateTree, changedControlPaths, followUp }) {
  const pr = event?.pull_request;
  assert.match(pr?.head?.sha ?? "", /^[0-9a-f]{40}$/, "Requires exact PR head SHA");
  assert.notEqual(pr.head.sha, approved.headSha, "No controls commit present");
  assert.equal(pr.draft, true, "This policy is limited to a draft validation run");
  if (followUp) {
    assert.equal(reviewedParents.length, 1, "Follow-up must be a single child of the previous controls");
    assert.deepEqual(followUp.previousParents, [approved.headSha], "Previous controls must be a single child of the reviewed runtime");
    assert.equal(followUp.previousTree, firstControlsTree, "Previous controls tree was not the one already reviewed");
    assert.deepEqual([...followUp.changedPaths].sort(), [...followUpControlPaths], "Unexpected path in the follow-up controls commit");
  } else {
    assert.deepEqual(reviewedParents, [approved.headSha], "First controls must be the only direct child of the reviewed commit");
  }
  assert.equal(reviewedMergeBase, approved.baseSha, "Candidate no longer uses the reviewed base");
  assert.match(candidateTree ?? "", /^[0-9a-f]{40}$/);
  assert.equal(checkoutTree, candidateTree, "Test checkout is not the exact candidate tree");
  const expectedControlPaths = followUp
    ? [...new Set([...reviewedControlPaths, ...followUpControlPaths])].sort()
    : [...reviewedControlPaths];
  assert.deepEqual([...changedControlPaths].sort(), expectedControlPaths, "Unexpected change beyond the reviewed control files");
  assert.equal(eventName, "pull_request", "Requires a pull request event");
  assert.equal(event?.number, approved.number, "Only the reviewed PR");
  assert.equal(pr.base?.repo?.full_name, approved.repository, "Wrong base repository");
  assert.equal(pr.head?.repo?.full_name, approved.repository, "Wrong head repository");
  assert.equal(pr.base?.ref, approved.baseRef, "Wrong target branch");
  assert.equal(pr.base?.sha, approved.baseSha, "Base moved; re-review required");
  assert.equal(pr.head?.ref, approved.headRef, "Wrong source branch");
}

// The later, explicitly reviewed replay correction is content-addressed. The
// previous control must still run against the unchanged historical candidate;
// every functional suite still runs against the current candidate checkout.
const replayBaseline = "f92b940c4e6b84b6f4a9ae8f9378e5ea5c6fbf0a";
const replayBaselineTree = "640c2359b3c01933805bb6630fe47aef3ef2dd87";
const replayRuntimeTree = "46aceab231db5fc9355d07d9dabe312d42da76e7";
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
  assert.equal(event.number, approved.number);
  assert.equal(pr.draft, true);
  assert.equal(pr.base.repo.full_name, approved.repository);
  assert.equal(pr.head.repo.full_name, approved.repository);
  assert.equal(pr.base.ref, approved.baseRef);
  assert.equal(pr.head.ref, approved.headRef);
  assert.equal(pr.base.sha, approved.baseSha);
  assert.equal(git("merge-base", pr.base.sha, current), approved.baseSha);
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
  assert.deepEqual(changed(runtime, current), ["scripts/verify-vrbo-contact-notice-scope.mjs"]);
  return { event: { ...event, pull_request: { ...pr, head: { ...pr.head, sha: replayBaseline } } },
    checkoutTree: replayBaselineTree };
}
// The published replay draft changed a frozen worker. The next exact delta
// restores those bytes and invokes the pilot queue via the existing service.
const frozenPrior = "116a16b0f03c6e74fc4b00b783feb038336fc958";
const frozenPriorTree = "b8a32821873708603fe0231f671f0361d9439be1";
const frozenRuntimeTree = "e9c81e7b71deb383196ed175ebadb45ad7271054";
function reviewedFrozenCandidate(eventName, event) {
  const pr = event?.pull_request;
  const current = pr?.head?.sha;
  const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 }).trim();
  assert.match(current ?? "", /^[0-9a-f]{40}$/);
  if (current === replayBaseline || current === frozenPrior) return reviewedReplayCandidate(eventName, event);
  assert.equal(eventName, "pull_request");
  assert.equal(event.number, approved.number);
  assert.equal(pr.draft, true);
  assert.equal(pr.base.repo.full_name, approved.repository);
  assert.equal(pr.head.repo.full_name, approved.repository);
  assert.equal(pr.base.ref, approved.baseRef);
  assert.equal(pr.head.ref, approved.headRef);
  assert.equal(pr.base.sha, approved.baseSha);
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
  assert.deepEqual(paths(runtime, current), ["scripts/verify-vrbo-contact-notice-scope.mjs"]);
  assert.deepEqual(paths(pr.base.sha, current).filter(name =>
    name.startsWith("src/pms/") || name.startsWith("src/workers/") ||
    ["src/distribution/channex-readonly.http-transport.ts", "src/distribution/channex-white-label.http-transport.ts"].includes(name)), []);
  // Reuse the previous exact candidate proof without replacing the live checkout
  // used by any of the regular certification jobs.
  return reviewedReplayCandidate(eventName, { ...event, pull_request: { ...pr, head: { ...pr.head, sha: frozenPrior } } }, frozenPriorTree);
}
function officialMain() {
  const eventName = process.env.GITHUB_EVENT_NAME;
  const liveEvent = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
  const { event, checkoutTree } = reviewedFrozenCandidate(eventName, liveEvent);
  const candidateSha = event?.pull_request?.head?.sha;
  assert.match(candidateSha ?? "", /^[0-9a-f]{40}$/);
  const git = (...args) => execFileSync("git", args, { maxBuffer: 4 * 1024 * 1024 });
  const gitText = (...args) => git(...args).toString().trim();
  const changed = (from, to) => git("diff", "--name-only", "--no-renames", "-z", from, to)
    .toString().split("\0").filter(Boolean);
  const parents = (sha) => gitText("show", "-s", "--format=%P", sha).split(/ +/);
  const reviewedParents = parents(candidateSha);
  const [parent] = reviewedParents;
  const followUp = reviewedParents.length === 1 && parent !== approved.headSha ? {
    previousParents: parents(parent),
    previousTree: gitText("rev-parse", parent + "^{tree}"),
    changedPaths: changed(parent, candidateSha),
  } : undefined;
  verifyOfficialCandidate({
    eventName, event, reviewedParents, followUp,
    reviewedMergeBase: gitText("merge-base", approved.baseSha, candidateSha),
    checkoutTree,
    candidateTree: gitText("rev-parse", candidateSha + "^{tree}"),
    changedControlPaths: changed(approved.headSha, candidateSha),
  });
  // Re-validate the unchanged runtime candidate separately from the controls commit.
  verifyReviewedMetadata({
    eventName,
    event: { ...event, pull_request: { ...event.pull_request, head: { ...event.pull_request.head, sha: approved.headSha } } },
    mergeBase: gitText("merge-base", approved.baseSha, approved.headSha),
    changedPaths: changed(approved.baseSha, approved.headSha),
  });
  verifyReviewedContents({
    baseSchema: git("show", approved.baseSha + ":" + schemaPath),
    headSchema: git("show", candidateSha + ":" + schemaPath),
    migration: git("show", candidateSha + ":" + migrationPath),
  });
  console.log("Exactly the reviewed Vrbo runtime plus the scoped controls commits. Continue with all normal functional suites.");
}

function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--official-candidate") return officialMain();
  let event;
  if (args.length) {
    assert.equal(args.length, 2, "Expected --reviewed-pull-request and a GitHub API response");
    assert.equal(args[0], "--reviewed-pull-request");
    event = reviewedApiEvidence({
      eventName: process.env.GITHUB_EVENT_NAME,
      review: JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8")),
      candidate: JSON.parse(readFileSync(args[1], "utf8")),
    });
  } else {
    event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
  }
  const git = (...args) => execFileSync("git", args, { maxBuffer: 4 * 1024 * 1024 });
  // Read only pinned Git objects, never execute the branch under review.
  verifyReviewedMetadata({
    eventName: process.env.GITHUB_EVENT_NAME,
    event,
    mergeBase: git("merge-base", approved.baseSha, approved.headSha).toString().trim(),
    changedPaths: git("diff", "--name-only", "--no-renames", "-z", approved.baseSha, approved.headSha)
      .toString().split("\0").filter(Boolean),
  });
  verifyReviewedContents({
    baseSchema: git("show", approved.baseSha + ":" + schemaPath),
    headSchema: git("show", approved.headSha + ":" + schemaPath),
    migration: git("show", approved.headSha + ":" + migrationPath),
  });
  console.log("Exact reviewed Vrbo scope verified. Functional certification is separate.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();

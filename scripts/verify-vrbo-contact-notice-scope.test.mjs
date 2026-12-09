import assert from "node:assert/strict";
import test from "node:test";
import { gitBlobId, reviewedApiEvidence, verifyOfficialCandidate, verifyReviewedContents, verifyReviewedMetadata } from "./verify-vrbo-contact-notice-scope.mjs";

const repository = "freddiefernandezmaysonet-netizen/pin-go-backend";
const base = "da4df14b9fa0c1cf3e692ef18b03b100058abdbf";
const candidate = "ad986c9c47584ae30b6c26fef7fcdf697a9e657a";
const expected = [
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
];

function fixture() {
  return {
    eventName: "pull_request",
    event: { number: 550, pull_request: {
      base: { repo: { full_name: repository }, ref: "main", sha: base },
      head: { repo: { full_name: repository }, ref: "codex/vrbo-contact-notice-workers-1208", sha: candidate },
    } },
    mergeBase: base,
    changedPaths: [...expected].reverse(),
  };
}

test("accepts only the reviewed candidate and ignores path ordering", () => {
  assert.doesNotThrow(() => verifyReviewedMetadata(fixture()));
});
const metadataCases = [
  ["manual dispatch", v => { v.eventName = "workflow_dispatch"; }, /pull request event/],
  ["other PR", v => { v.event.number = 549; }, /reviewed PR/],
  ["fork", v => { v.event.pull_request.head.repo.full_name = "fork/pin-go-backend"; }, /head repository/],
  ["different base repository", v => { v.event.pull_request.base.repo.full_name = "fork/pin-go-backend"; }, /base repository/],
  ["other target", v => { v.event.pull_request.base.ref = "release"; }, /target branch/],
  ["moved base", v => { v.event.pull_request.base.sha = "0".repeat(40); }, /Base moved/],
  ["other source branch", v => { v.event.pull_request.head.ref = "another-branch"; }, /source branch/],
  ["moved candidate", v => { v.event.pull_request.head.sha = "0".repeat(40); }, /Candidate moved/],
  ["wrong ancestor", v => { v.mergeBase = "0".repeat(40); }, /reviewed ancestor/],
  ["extra certified file", v => { v.changedPaths.push("src/pms/ingest/channex-global-feed.service.ts"); }, /Exact reviewed paths/],
  ["missing file", v => { v.changedPaths.pop(); }, /Exact reviewed paths/],
  ["duplicated path", v => { v.changedPaths.push(v.changedPaths[0]); }, /Exact reviewed paths/],
];
for (const [label, mutate, pattern] of metadataCases) {
  test("rejects " + label, () => {
    const source = fixture();
    mutate(source);
    assert.throws(() => verifyReviewedMetadata(source), pattern);
  });
}

test("hashes exact Git blob bytes without newline normalization", () => {
  assert.equal(gitBlobId(Buffer.from("hello\n")), "ce013625030ba8dba906f756967f9e9ca394464a");
  assert.notEqual(gitBlobId("hello\r\n"), gitBlobId("hello\n"));
});
test("rejects a mismatched schema or SQL in the pinned-content check", () => {
  assert.throws(() => verifyReviewedContents({baseSchema: "", headSchema: "", migration: ""}), /baseline Prisma schema/);
});

function apiFixture() {
  const { event, eventName } = fixture();
  return {
    eventName,
    review: { number: 553, pull_request: {
      draft: true, base: structuredClone(event.pull_request.base),
      head: { repo: { full_name: repository }, ref: "codex/vrbo-contact-notice-scope-review-1209" },
    } },
    candidate: { number: 550, state: "open", draft: true, ...event.pull_request },
  };
}
test("review-only workflow accepts the exact open draft and verifies its scope", () => {
  const data = fixture();
  data.event = reviewedApiEvidence(apiFixture());
  assert.doesNotThrow(() => verifyReviewedMetadata(data));
});
for (const [name, mutate] of [
  ["manual invocation", x => { x.eventName = "workflow_dispatch"; }],
  ["wrong review PR", x => { x.review.number = 552; }],
  ["non-draft review", x => { x.review.pull_request.draft = false; }],
  ["forked review", x => { x.review.pull_request.head.repo.full_name = "fork/pin-go-backend"; }],
  ["different review branch", x => { x.review.pull_request.head.ref = "unrelated"; }],
  ["moved review base", x => { x.review.pull_request.base.sha = "0".repeat(40); }],
  ["closed candidate", x => { x.candidate.state = "closed"; }],
  ["non-draft candidate", x => { x.candidate.draft = false; }],
  ["wrong candidate PR", x => { x.candidate.number = 549; }],
  ["moved candidate", x => { x.candidate.head.sha = "0".repeat(40); }],
]) {
  test("review-only workflow rejects " + name, () => {
    const request = apiFixture();
    mutate(request);
    assert.throws(() => verifyReviewedMetadata({ ...fixture(), event: reviewedApiEvidence(request) }));
  });
}

const exactControls = [
  ".github/workflows/ota-airbnb-listing-discovery.yml",
  ".github/workflows/sales-voice-crm-foundation-v1.yml",
  ".github/workflows/sales-voice-main-integration-certification.yml",
  ".github/workflows/sales-voice-recovery-lease-certification.yml",
  "scripts/verify-vrbo-contact-notice-constraint.sql",
  "scripts/verify-vrbo-contact-notice-scope.mjs",
  "scripts/verify-vrbo-contact-notice-scope.test.mjs"
];
function officialFixture() {
  const { eventName, event } = fixture();
  event.pull_request.draft = true;
  event.pull_request.head.sha = "4".repeat(40);
  return { eventName, event, reviewedParents: [candidate], reviewedMergeBase: base,
    checkoutTree: "5".repeat(40), candidateTree: "5".repeat(40), changedControlPaths: [...exactControls].reverse() };
}
test("official check accepts only the direct review-controls commit with exact checked-out tree", () => {
  assert.doesNotThrow(() => verifyOfficialCandidate(officialFixture()));
});
for (const [name, modify] of [
  ["wrong PR", e => e.event.number = 549],
  ["fork", e => e.event.pull_request.head.repo.full_name = "fork/pin-go-backend"],
  ["wrong branch", e => e.event.pull_request.head.ref = "unrelated"],
  ["moved base", e => e.event.pull_request.base.sha = "0".repeat(40)],
  ["wrong checkout", e => e.checkoutTree = "0".repeat(40)],
  ["invalid sha", e => e.event.pull_request.head.sha = "refs/something"],
  ["new runtime path", e => e.changedControlPaths.push("src/workers/reservation.worker.ts")],
  ["changed migration", e => e.changedControlPaths.push("prisma/migrations/20261208160000_vrbo_contact_notice_settings/migration.sql")],
  ["missing guard path", e => e.changedControlPaths.pop()],
  ["not a direct child", e => e.reviewedParents = ["0".repeat(40)]],
  ["merge commit as candidate", e => e.reviewedParents.push("1".repeat(40))],
  ["wrong merge ancestor", e => e.reviewedMergeBase = "0".repeat(40)],
  ["manual trigger", e => e.eventName = "workflow_dispatch"],
  ["not draft", e => e.event.pull_request.draft = false],
]) {
  test("official check rejects " + name, () => {
    const input = officialFixture();
    modify(input);
    assert.throws(() => verifyOfficialCandidate(input));
  });
}

const followUpControls = [
  ".github/workflows/ota-initial-distribution-enablement.yml",
  ".github/workflows/sales-voice-live-sip-mount-v1.yml",
  "scripts/verify-vrbo-contact-notice-scope.mjs",
  "scripts/verify-vrbo-contact-notice-scope.test.mjs"
];
function followUpFixture() {
  const input = officialFixture();
  input.reviewedParents = ["a".repeat(40)];
  input.changedControlPaths = [...new Set([...exactControls, ...followUpControls])].reverse();
  input.followUp = { previousParents: [candidate],
    previousTree: "89b2b5f13eb7d4dddf5c374c1708158b494dbe19", changedPaths: [...followUpControls].reverse() };
  return input;
}
test("official check accepts the two exact downstream controls on the reviewed first controls tree", () => {
  assert.doesNotThrow(() => verifyOfficialCandidate(followUpFixture()));
});
for (const [name, mutate] of [
  ["rewritten first controls tree", v => v.followUp.previousTree = "1".repeat(40)],
  ["unpinned runtime", v => v.followUp.previousParents = ["1".repeat(40)]],
  ["extra previous control commit", v => v.followUp.previousParents.push("1".repeat(40))],
  ["merged follow-up", v => v.reviewedParents.push("1".repeat(40))],
  ["extra follow-up path", v => v.followUp.changedPaths.push("src/workers/reservation.worker.ts")],
  ["removed follow-up file", v => v.followUp.changedPaths.pop()],
  ["modified original SQL", v => v.changedControlPaths.push("prisma/migrations/20261208160000_vrbo_contact_notice_settings/migration.sql")],
  ["moved base", v => v.event.pull_request.base.sha = "1".repeat(40)],
]) {
  test("follow-up controls reject " + name, () => {
    const v = followUpFixture();
    mutate(v);
    assert.throws(() => verifyOfficialCandidate(v));
  });
}

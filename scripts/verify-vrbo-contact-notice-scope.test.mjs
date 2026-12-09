import assert from "node:assert/strict";
import test from "node:test";
import { gitBlobId, verifyReviewedContents, verifyReviewedMetadata } from "./verify-vrbo-contact-notice-scope.mjs";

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

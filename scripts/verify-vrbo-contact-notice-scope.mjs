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

function main() {
  const args = process.argv.slice(2);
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

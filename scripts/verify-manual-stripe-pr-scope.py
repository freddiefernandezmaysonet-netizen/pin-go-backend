"""Exact reviewed scope of manual Stripe checkout PR #562.

This check permits only the reviewed implementation and its CI scope adapter.
The certified Channex fingerprint and runtime checks remain separate and mandatory.
"""
import hashlib
import json
import os
import re
import subprocess
from pathlib import Path

REPO = "freddiefernandezmaysonet-netizen/pin-go-backend"
BASE = "da4df14b9fa0c1cf3e692ef18b03b100058abdbf"
REVIEWED_HEAD = "22132e2b819d5395a79da275ce60879386c980f1"
BRANCH = "agent/manual-reservation-stripe-api-20261228"
PR_NUMBER = 562
MANIFEST = "scripts/manual-stripe-pr-scope.json"
CONTROL_FILES = {
    MANIFEST,
    "scripts/verify-manual-stripe-pr-scope.py",
    "scripts/verify-manual-stripe-pr-scope.test.py",
}
WORKER = "src/workers/reservation.worker.ts"
MIGRATION = "prisma/migrations/20261223000000_manual_reservation_payment/migration.sql"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def verify_event(event, env):
    pr = event.get("pull_request", {})
    head, base = pr.get("head", {}), pr.get("base", {})
    require(
        env.get("GITHUB_EVENT_NAME") == "pull_request"
        and env.get("GITHUB_REPOSITORY") == REPO
        and event.get("number") == PR_NUMBER
        and head.get("repo", {}).get("full_name") == REPO
        and base.get("repo", {}).get("full_name") == REPO
        and head.get("ref") == BRANCH
        and base.get("ref") == "main"
        and base.get("sha") == BASE
        and re.fullmatch(r"[a-f0-9]{40}", head.get("sha", "")),
        "Manual Stripe scope is restricted to reviewed same-repo PR #562 on its exact base",
    )
    return head["sha"]


def verify_scope(changed, hashes, expected):
    require(set(changed) == set(expected) | CONTROL_FILES,
            f"Exact manual Stripe paths required: {sorted(set(changed) ^ (set(expected) | CONTROL_FILES))}")
    require(WORKER in expected and MIGRATION in expected,
            "Reviewed reservation worker and additive migration are mandatory")
    for path, digest in expected.items():
        require(re.fullmatch(r"[a-f0-9]{64}", digest) is not None and hashes.get(path) == digest,
                f"Reviewed content mismatch: {path}")


def git(*args):
    return subprocess.check_output(["git", *args])


def ancestor(earlier, later):
    subprocess.run(["git", "merge-base", "--is-ancestor", earlier, later], check=True)


def main():
    event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())
    head = verify_event(event, os.environ)
    ancestor(BASE, head)
    ancestor(REVIEWED_HEAD, head)
    ancestor(head, "HEAD")  # Supports the actual PR merge-ref checkout, not an arbitrary branch.
    require(git("merge-base", BASE, "HEAD").decode().strip() == BASE,
            "Unexpected integration base")
    git("diff", "--check", BASE, "HEAD", "--")
    expected = json.loads(Path(MANIFEST).read_text())
    changed = git("diff", "--no-renames", "--name-only", "-z", BASE, "HEAD", "--").decode().strip("\0").split("\0")
    hashes = {path: sha256(git("show", f"HEAD:{path}")) for path in expected}
    verify_scope(changed, hashes, expected)
    # Confirm the reviewed candidate itself contains the exact bytes tested on the merge ref.
    for path in set(expected) | CONTROL_FILES:
        require(git("show", f"{head}:{path}") == git("show", f"HEAD:{path}"),
                f"Checkout differs from PR head: {path}")
    # Explicit negative boundary in addition to the pinned exact paths.
    git("diff", "--exit-code", BASE, "HEAD", "--", "src/pms", "src/distribution",
        "src/workers", ":(exclude)src/workers/reservation.worker.ts",
        "prisma/schema.prisma", "package.json", "package-lock.json",
        "src/services/ttlock/ttlock.brain.ts")
    print("PR #562 exact reviewed manual-payment scope, migration and worker verified.")
    print("All operational certification steps remain enabled.")


if __name__ == "__main__":
    main()

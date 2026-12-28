"""Positive and negative scope gate controls; no network or database."""
import importlib.util
import pathlib
import unittest

spec = importlib.util.spec_from_file_location(
    "scope", pathlib.Path(__file__).with_name("verify-manual-stripe-pr-scope.py"))
scope = importlib.util.module_from_spec(spec)
spec.loader.exec_module(scope)


class ManualStripeScope(unittest.TestCase):
    def setUp(self):
        self.expected = {scope.WORKER: "a" * 64, scope.MIGRATION: "b" * 64,
                         "src/services/manual-reservation-payment.store.ts": "c" * 64}
        self.paths = set(self.expected) | scope.CONTROL_FILES
        self.env = {"GITHUB_EVENT_NAME": "pull_request", "GITHUB_REPOSITORY": scope.REPO}
        self.event = {"number": scope.PR_NUMBER, "pull_request": {
            "head": {"repo": {"full_name": scope.REPO}, "ref": scope.BRANCH, "sha": "d" * 40},
            "base": {"repo": {"full_name": scope.REPO}, "ref": "main", "sha": scope.BASE}}}

    def test_exact_snapshot(self):
        self.assertEqual(scope.verify_event(self.event, self.env), "d" * 40)
        scope.verify_scope(self.paths, self.expected, self.expected)

    def test_extra_channex_transport(self):
        with self.assertRaises(ValueError):
            scope.verify_scope(self.paths | {"src/pms/outbound/channex-ari-outbox.service.ts"}, self.expected, self.expected)

    def test_missing_expected_path(self):
        with self.assertRaises(ValueError):
            scope.verify_scope(self.paths - {scope.WORKER}, self.expected, self.expected)

    def test_worker_bytes_tampered(self):
        with self.assertRaises(ValueError):
            scope.verify_scope(self.paths, {**self.expected, scope.WORKER: "0" * 64}, self.expected)

    def test_migration_bytes_tampered(self):
        with self.assertRaises(ValueError):
            scope.verify_scope(self.paths, {**self.expected, scope.MIGRATION: "0" * 64}, self.expected)

    def test_other_pr(self):
        self.event["number"] += 1
        with self.assertRaises(ValueError):
            scope.verify_event(self.event, self.env)

    def test_other_branch(self):
        self.event["pull_request"]["head"]["ref"] = "unreviewed"
        with self.assertRaises(ValueError):
            scope.verify_event(self.event, self.env)

    def test_fork(self):
        self.event["pull_request"]["head"]["repo"]["full_name"] = "fork/pin-go-backend"
        with self.assertRaises(ValueError):
            scope.verify_event(self.event, self.env)

    def test_moved_base(self):
        self.event["pull_request"]["base"]["sha"] = "f" * 40
        with self.assertRaises(ValueError):
            scope.verify_event(self.event, self.env)

    def test_non_pr(self):
        self.env["GITHUB_EVENT_NAME"] = "workflow_dispatch"
        with self.assertRaises(ValueError):
            scope.verify_event(self.event, self.env)


if __name__ == "__main__":
    unittest.main()

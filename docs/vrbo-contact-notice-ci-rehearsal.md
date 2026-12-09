# Vrbo contact notice: CI rehearsal only

This draft rehearses four existing regression suites against **only** worker draft [#550](https://github.com/freddiefernandezmaysonet-netizen/pin-go-backend/pull/550), reviewed at `ad986c9c47584ae30b6c26fef7fcdf697a9e657a` on `da4df14b9fa0c1cf3e692ef18b03b100058abdbf`. It does not alter, satisfy, or replace the required workflow results on #550. In particular, the separate API draft #549 and the dashboard draft are not in its scope.

The review job checks the current #550 metadata from GitHub, exact refs and changed paths, and pinned schema and migration blob identities. A moved base/head, wrong repository, extra file or modified schema/SQL requires re-review. All four rehearsal jobs depend on that check and run on the pinned worker commit, not on a branch tip. The existing workflow definitions and branch protection remain untouched.

- **Airbnb:** retains the listing and lifecycle checks and test suites, plus a frozen-source diff and the certified Channex fingerprint check.
- **Sales CRM and recovery:** build the exact baseline in separate disposable PostgreSQL instances, retain the original sentinel checks, apply only the actual Vrbo SQL, and compare schema parity. The CRM job additionally checks the native recipient constraint: titular alone, titular plus one, two additional rejected, and the titular cannot be repeated.
- **Sales integration:** retains the seven disposable database setup, bundle, typechecks, and functional suites; this job alone is not migration evidence.

No production databases, provider credentials, messages or calls. A passing rehearsal is supporting evidence for a subsequent separately reviewed integration into the official checks, not an approval to merge, deploy or enable Vrbo.

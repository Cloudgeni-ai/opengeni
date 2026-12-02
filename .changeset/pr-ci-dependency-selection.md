---
---

CI only: PR CI always runs the PR's own changed unit tests, runs the prompt lock suites whenever a file they depend on changes, and ranks its test sample by a file dependency graph (including config and build output a test reads) and by what the diff changed, so tests that used to fail only in Batch run on the PR.

# CDLD Preservation Recovery

## Canonical source

Repository: `https://github.com/nakfreeajer/Chrome-Dual-Layer-Debugger`

Prepared branch: `preservation/20261216-local-consolidation`. The candidate is based on the current public diagnostic tip and retains its governance ancestry. This branch is a preservation snapshot, not implementation acceptance or release qualification.

## Fresh clone

1. Authenticate to GitHub and clone the repository. After publication, check out `preservation/20261216-local-consolidation` and verify the branch commit SHA from the preservation receipt.
2. Confirm `git remote -v`, `git status`, and the candidate SHA. Read `AGENTS.md`, `docs/AGENT_WORKFLOW.md`, `docs/PROJECT_BRIEF.md`, and the Human Owner's [CDLD Objective Lock](https://docs.google.com/document/d/1llagirZ6XPe9kDI57pSzqHB6P_-JGCMilfwVO0xv47E/edit).
3. Install Node.js 18 or later and npm. The lockfile is v3. The manifest pins `gas-remote-debug` to Git commit `75462b81c55c6c113e552dcd5544949bd765e90a`, plus Playwright, `ws`, TypeScript, and their type packages. The separate local inspection checkout is not required; the pinned public Git dependency is the recovery source.
4. Only after separately authorized environment setup, use the committed package lock to reconstruct dependencies. No installation or test run is performed by this preservation candidate.
5. Restore ignored `.agent-work` evidence only from the encrypted owner-only archive described below. Do not put that evidence on a public branch. The archive also retains the exact original local Git refs, working files, untracked files, and four otherwise-unreferenced Git blobs.

## Supplementary secure recovery

Owner-only Google Drive recovery folder ID: `1NF6qfYLLIxS83uYbsSMqtlPx7MtSo0KC`.

Expected archive filename: `CDLD_Original_Preservation_20261216.zip.gpg`. Before decryption, verify its SHA256 against the Drive file metadata and the Human Owner's preservation receipt. GPG AES-256 passphrase is held by the Human Owner and is not stored in this repository. After decryption, extract with paths intact and verify every file against `RECOVERY-MANIFEST.json`. Verify both Git bundles and overlay the `working-tree` files to restore the local state. The private `.agent-work` tree and four dangling blobs are retained as restricted source evidence.

## Governance and STOP

CDLD-OBJECTIVE-001 remains unchanged: integrate Playwright with the existing GAS Remote Debugger for supported operations on ordinary Chrome and GAS/OOPIF targets. The Human Owner authorized this activity only as non-product preservation on 16 December 2026.

The historical STOP remains active. The Objective Lock records CORE-04 consumer proof 1F as `INCONCLUSIVE_CLEANUP`, F36 as `INCONCLUSIVE / EXHAUSTED`, and historical status `HISTORICAL_STOP_TRIGGERED`. It explicitly says no further live run, source modification, or successor milestone is automatically authorized. Preservation does not resume those activities. Required runtime credentials, browser targets, and any live-operation authorization must be supplied separately; none are stored in this repository.


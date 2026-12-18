# Chrome Dual-Layer Debugger — portable recovery guide

This is preservation-only recovery documentation. This is a separately Human-authorized non-product preservation activity, not a CORE milestone, browser integration attempt, implementation acceptance, or runtime qualification.

## Repository and distinct source states

Repository: `nakfreeajer/Chrome-Dual-Layer-Debugger` (public). Clone `https://github.com/nakfreeajer/Chrome-Dual-Layer-Debugger.git`.

- Default source baseline: `main` at `74b3f80d875a52c6c6558053bb6a4f32a9267172`.
- Individually accepted capability checkpoint: RELAY.1B at `85310e450705e1671ef9e6af22eeae6d9dbcc519`, verified as an ancestor of main. This checkpoint does not establish aggregate acceptance of main.
- Diagnostic state: `diagnostic/owned-browser-startup-1b` at `a0a75f39e51af6bb8a343d8eec787f0023ee007d`.
- Other preserved remote states: `docs/cdld-unified-consumer-routing-20261112` at `5855ba725616336ae1a28f3ab661f88e0354dca2` and `safety/blocked-trusted-test-20261024` at `7360b453583518ddcdd5d207a8255fe839ab4a17`; neither is a mainline acceptance.
- Unaccepted preservation candidate: `preservation/20261216-local-consolidation` at `2b1182043676f384249eeee100317bcb89558410`, based on the diagnostic state. Keep it separate from main and the diagnostic branch.
- Documentation preservation destination: `preservation/20261218-portable-recovery`. This is a recovery-documentation ref, not an accepted development state.

The original local HEAD, dirty changes, bundles, and restricted evidence are recoverable through the verified owner-controlled encrypted archive. Authorized owners can find the retrieval references and the existing split-archive reassembly instructions in the private recovery register. Verify parts, reassembly, manifest, and Git bundles there. Do not copy restricted evidence into this public repository.

CDLD-OBJECTIVE-001 v1.0 and its Objective Gate remain unchanged. Historical `F36` is `INCONCLUSIVE / EXHAUSTED`; `HISTORICAL_STOP_TRIGGERED` remains in force. No browser startup, attachment, CDP connection, GAS/OOPIF test, implementation, or milestone acceptance is authorized here.

## Runtime and dependency evidence

The main and diagnostic refs declare Node `>=18`, `gas-remote-debug` at commit `75462b81c55c6c113e552dcd5544949bd765e90a`, Playwright `^1.63.0`, TypeScript `^5.9.0`, and `@types/node` `^22.0.0`. The main/diagnostic refs have no package lock, so their semver dependencies are not reproducibly resolved. The unaccepted preservation candidate contains a lockfile that pins Playwright `1.63.0`, `ws 8.22.0`, TypeScript `5.9.3`, `@types/node 22.20.4`, `@types/ws 8.18.2`, and the same `gas-remote-debug` commit. That lock applies only to the candidate and does not make main reproducible or accepted.

The broad `test` script was not run; browser startup, attachment, CDP, and GAS/OOPIF operations are outside this recovery scope. No dependency installation or project qualification was performed. A clean clone does not establish runtime reproducibility.

## Recovery and next action

Clone and verify the repository and `main` SHA. Fetch the accepted checkpoint, diagnostic ref, and preservation candidate separately; verify each full SHA and retain their distinct meanings. Preserve the historical STOP. Current action: HOLD. This guide is not a CORE milestone proposal and does not authorize browser integration or execution.

Keep private archive references, credentials, private identifiers, and raw restricted evidence in the owner-controlled private recovery register or secure storage, outside this public repository.

# Gallery regression audit

Routing: focused AUDIT -> GATE; read-only investigation. No production or canonical test changes.

## Reproduction

TEMP and TMP: D:/skill/CodeX-Asset-Batch-Tool/.scratch/season-gallery/regression-fixes

node --test --test-name-pattern="active trash suppresses a stored historical alias|permanent purge removes only exact covered aliases|first rebuild after receipt-store crash" tests/gallery-group-lifecycle.test.mjs tests/gallery-trash-identity-regressions.test.mjs tests/gallery-lifecycle-terminal-ownership.test.mjs

Sandbox first failed to spawn Node children (EPERM). Same command with reviewed escalation reproduced all three original failures: two missing alias assertions and GALLERY_OUTPUT_PATH_CONFLICT during first rebuild. Runtime 0.47s.

## Ranked hypotheses and probes

1. Alias tests rely on obsolete automatic historical scanning during formal registration. Prediction: explicitly scan the PNG before formal registration will create the intended pre-existing historical state. Confirmed: probe-group.mjs and probe-trash.mjs add one public refresh listing before registration and retain every original assertion; both pass.
2. Crash recovery coverage misses explicit legacy filename aliases. Prediction: filtering scan output with existing historicalAliasCoveredByReceipt against stored receipts will allow recovery while preserving inode assertions. Confirmed: probe-terminal-covered.mjs retains original custom asset ID and all assertions; passes.
3. Replacement file inode handling itself causes the failure. Prediction: changing only the asset ID spelling should not cure a filesystem identity defect. Contradicted: probe-terminal-normal-id.mjs changes CHAR-NEW-PRIMARY to CHAR-009-EP1 and passes. Original same-byte replacement inode assertions still hold.

Combined four-probe execution: 4 passed, 0 failed; runtime 3.53s. No assertion weakened.

## Findings

P2 product bug: src/server/gallery-service.mjs reconcileInternal, lines 178-183. generationCoverage/sourceCoverageKey only match assetKey, path, hash, and size. After receipt-store crash before group publication, stable output is not yet suppressed by currentByGroup. Historical scan parses an older custom asset ID filename as legacy-<digest>, so coverage misses an otherwise exact historical alias. storeImmutableReceipt then correctly rejects its other-group claim to the occupied formal source path. Existing historicalAliasCoveredByReceipt expresses the exact expected equivalence and can filter it before attempted storage.

Test fixture defects: tests/gallery-group-lifecycle.test.mjs at active trash suppresses..., and tests/gallery-trash-identity-regressions.test.mjs at permanent purge removes only.... registerReceipt intentionally passes registeringSourcePath to suppress its own output from historical import. These tests never establish the historical alias they assert exists. Explicitly materialize it through list(refresh:true) before registration; retain all delete, restore, purge, alias absence, blob survival, and replacement-owner assertions.

## Gate recommendation

Structural: Local Fix. Execution: Local Fix Only, separately for product behavior and fixture setup.

Product expected scope: src/server/gallery-service.mjs; target under 15 changed lines using existing exact alias contract before scanned receipt storage. Existing terminal test is the red regression. Forbidden: weakening stable-output ownership, receipt validation, identity/acquisition checks, filename contract, or deleting test assertions.

Fixture expected scope: tests/gallery-group-lifecycle.test.mjs and tests/gallery-trash-identity-regressions.test.mjs; target under 20 changed lines, public historical scan setup only. Avoid modifying unrelated helper behavior where a test-local setup or opt-in is sufficient.

Verification: original three-test command, then complete three touched test files. Related gallery stable-output / recovery suites if a new concern appears. Stop and re-gate if fix requires widening accepted conflicts or changing persistence contracts. Rollback only this follow-up patch against the recorded current workspace, never user changes.

Residual risk: probes establish minimal cause and proposed direction; canonical fix and regression suite remain for coordinating agent. Birthtime cases excluded by assignment. Scratch probe copies are diagnostic artifacts, not replacement tests.

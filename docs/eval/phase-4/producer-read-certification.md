# Phase 4 producer and read evidence

December 7 continuation on `phase/4-transactional-canonical-core`. This evidence supplements the retained implementation; it does not replace the current-source closure matrix or AC10 live evidence.

## Adopted field matrix

The complete producer lists remain in `docs/architecture/writer-inventory.json` under `phase4FieldScoreboard`. The extension freeze remains 573 sites across 144 files. Arbitrary native extension execution remains explicitly unverified; the first-party host paths below do not grant extensions a public transaction capability.

| Adopted fields | Runtime evidence | Read and retirement evidence |
| --- | --- | --- |
| Accepted Story, hashes, order and head | `authorityRouter.test.js` runs the mounted shared lifecycle/acceptance coordinator, receipts, edits, required effects and reopen. `nativeSqlSmoke.test.ts` runs all seven original inputs through real `runTurn`, production draft callbacks, `commitPendingTurn`, host preparation and native SQL acceptance. | Bounded SQL Story/message reads; exact hash after closing/reopening the native connection after every accepted turn. Original source bytes remain unchanged. Raw append/history replacement reject. |
| Draft sets, attempts, revisions and selection | Mounted lifecycle/retry/edit/Continue and lost-response cases in `authorityRouter.test.js`; native transaction/process fixtures; the seven-turn renderer path. | Only the active set is inspected in normal gameplay. Draft transitions latch the whole core set. Frozen original journals remain evidence. |
| Identity/control and PC/NPC/place/enemy anchors | `producerRouting.test.js` executes real Zustand context/player editors and real collection transport against mounted native routes. `authorityRouter.test.js` covers control versions and human-agency rejection. `fieldAdapterParity.test.js` runs actual bundled enemy/worldmap calculations through the host adapters. | SQL identity/control joins; raw legacy state/collections/tables reject. Imported aliases remain compatibility references. New canonical IDs allocate inside SQL insertion. |
| Presence, location and on-stage membership | Real store updates, place collection transport and membership updates in `producerRouting.test.js`; actual worldmap calculation parity; mounted required acceptance effects and explicit-empty membership. | SQL presence joins and expected row versions. Travel/geometry remain remainders. No model-derived voluntary player movement is admitted by the optional proposal adapter. |
| Health/barrier and conditions | Real PC sheet/condition edits, NPC collection and enemy health/barrier/conditions in `producerRouting.test.js`; mounted HP annotation/core split cases and required acceptance rollback. | SQL health/active-condition joins. Annotation-only updates retain core versions/head. Raw generic enemy collection authority rejects. |
| Structured inventory and holder | Real context/inventory transport in `producerRouting.test.js`; container-to-PC adoption and immutable legacy-text projection in `authorityRouter.test.js`; canonical item mirror tests. | Indexed active holder join. Notes remain residual. Hydration and unrelated context edits preserve exact adopted fields and do not invoke legacy inventory/PC repair. |

`optionalCoreProposal.test.ts`, `npcTrack.test.ts` and `canonicalControlAgency.test.ts` exercise first-party proposal/automation refusal before unconfirmed core or human-controlled agency changes reach host callbacks. Static gates constrain the other inventoried producers to these shared host boundaries; the runtime tests above provide the field-aware evidence beyond the inventory itself.

## Corrected invariants

- `campaignHydrator` bypasses legacy PC/inventory repair for SQL-owned core data. `arcMigration.test.ts` verifies no repair save and preserves an exact item value that legacy normalization would change.
- Adopted ordinary context edits and location removal also bypass legacy context normalization. `canonicalPlayerView.test.ts` checks preservation during an unrelated context edit and a consistent inventory mirror.
- Locally queued state saves can follow a preceding successful tracked save in the same causal queue. Reads, external updates, storage replacement and lifecycle responses rotate the token revision and invalidate older captures. `campaignStateRoundTrip.test.ts` covers both the local-head progression and external-head rejection; late successful responses cannot overwrite newer read tokens.
- Canonical draft transitions drain their preceding renderer saves. The canonical user-message projection retains the host-owned original action, separately from temporary generation input annotations.
- Acceptance compares object values independent of object-key serialization order. Arrays and all values remain significant. This removes a false source conflict between a SQL projection and the renderer without weakening frozen-input checks.

## Bounded access and exports

`authorityRouter.test.js` hydrates and accepts with 3,000 historical turns while keeping the working window at 200 messages and the acceptance index view at 100 entries. `projectionQueries.test.js` creates 3,000 accepted turns and 6,000 layout records. It verifies bounded receipt lookups and an exact composite-key lookup for recent message layouts; the old `CAST`/`OR` history scan is removed. Current actor/health/presence/inventory joins are separate from accepted history and retain the existing campaign/record/active-holder indexes. Explicit bulk compatibility index/export operations remain distinct from bounded Story/acceptance windows.

`GET /api/campaigns/:id/core/export` produces a cited immutable `canonical-state-export-v1` JSON document under the live generation's `exports/` directory. It includes SQL-owned state and joined collections, labels the core and residual owners/versions, and binds the current head/storage/core version. The existing Markdown export remains a separate lossless human-readable projection. Exports never become a playable import or current-state authority. The state-export runtime test covers 250 messages beyond the normal window, repeat byte identity, unchanged authority/source bytes and invalid-request rejection.

## Lifecycle and evaluator additions

`continuation.test.js` already contained continuation/copy/rename/portable round trips. Five new actual child-process terminations cover continuation SQL commit/publication and copy identity installation/readiness/publication. Recovery requires exact-token lifetime/operation lease recovery, preserves the original committed identity and returns the same completed operation on repeated retry.

The new mounted portability evaluator exercises populated identity, health, presence, inventory, accepted prose, replay and original asset URL aliases across continuation, copy, rename and explicit portable import. The host conversion evaluator additionally copies a converted legacy-source campaign, covering the non-genesis adoption ledger and source provenance.

`phase4Completion` is derived from native fixture results, mounted scenarios, matching passing test suites, checksummed current-source final validation and the actual seven-input live report. A manually asserted completion field or stale source/test evidence cannot satisfy it. The new completion-evidence tests exercise these negatives. No prior baseline is repinned.

## Validation record

Exact final commands, exit codes and report hashes are generated in `.eval-output/phase4/final-validation.json`; the sanitized results and evaluator hash belong in the current status report after that matrix finishes. Earlier interrupted/failed development runs remain diagnostic history and are not passing closure evidence. The required dependency-graph command was attempted; `scripts/patch-graph-imports.mjs` is absent in this checkout.

## December 9 correction: normal-open index receipt expansion

The earlier bounded-window certification did not cover normal archive-index hydration. Independent reproduction found O(history) receipt expansion there. C1?C3 remediation supersedes that gap: index rows are lightweight joined metadata, receipt payload decoding is restricted to the recent message window, and the mounted 3,000-turn native-receipt fixture measures zero index receipt-origin/outcome-payload lookups. See [the before/after evidence](blocker-remediation.md). Destructive SQL history operations now reject before writes; full campaign deletion remains distinct. Configured private data roots are protected by actual Vite configuration and a static/public-serving guard.

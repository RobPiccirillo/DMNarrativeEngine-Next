# Package A implementation gate

Package A gate: **PASS** for 4A1–4A2. This is not production readiness or Phase 4 completion. Package B must mount the capabilities and preserve these invariants in gameplay.

| Requirement | Implementation and evidence |
| --- | --- |
| R01 | Separate native role and two checksummed migrations; typed history, lifecycle, control, outcomes, field layout, message links and lineage. `core.test.js`, `transaction.test.js`, `process.test.js`, `restore.test.js`. Native constraints, integrity/FK checks and immutable history remain enforced. |
| R02 | SQLite allocation, scoped StableIds, unique source-occurrence mappings, explicit accepted-exchange cross-representation decisions. Identity/control/holder/location ambiguity fails with no partial campaign. `core.test.js`, `adoptionCoverage.test.js`. |
| R03 | Native indexed/keyset reads, optimistic head/row versions, exact semantic replay, changed-request rejection, default-denied commands. No candidate read authority. `core.test.js`, `transaction.test.js`, `phase4Boundary.test.ts`. |
| R04 | Exact PC/NPC/place/enemy identity split; explicit current presence and ordered on-stage state; HP/barrier/conditions; structured items and current holders. Independently verified source values and exact reconstruction of every mixed source document. Per-field item corruption, controller, name, health, presence, on-stage, condition, FTS and lost-remainder negatives. `core.test.js`, `adoptionCoverage.test.js`. |
| R05 | Actual bundled enemy spawn/damage and world-map route/departure/arrival calculations feed the same narrow host adapters. Existing-row manual identity/profile/HP/condition/inventory adapters produce versioned typed operations; command service executes them atomically and rejects stale versions. Tactical data, geometry, travel, MP/stats, NPC processes and annotations remain legacy. `fieldAdapterParity.test.js`. Production facade mounting is Package B. |
| R06 | Sealed-byte import; independent source traversal and typed comparison; exact P3 receipt chain, intermediate A→B→A wording, accepted originals, tombstones, draft attempts/revisions/selection/display/provenance/movement, working/accepted message ownership and aborted visible fragments. No prose-derived holder or location. Ambiguous identity/control/profile/health/holder/location/mirrors block. `adoptionCoverage.test.js`, `core.test.js`. |

Verification rejects adopted fields duplicated into writable remainders, frozen lifecycle journals reintroduced as writable state, omitted noncore annotations and stale superseded enemy material. A valid existing enemy-storage migration receipt identifies the retired source as frozen evidence; a missing current target blocks. The importer does not repair that ambiguity.

Source files remain unchanged. Candidate and staging roles are distinct; native opener and static negatives reject staging-as-live, missing authoritative DB and raw core SQL outside repository capabilities. Existing application gameplay still uses the legacy path at this gate; no route selects a candidate.

Gate validation on this checkpoint:

- `npm.cmd run test:phase4 -- --maxWorkers=4`: 64 tests passed in seven files.
- `npm.cmd run test:phase2 -- --maxWorkers=4`: 59 tests passed in eight files. The initial restricted run encountered local socket/link permission errors and one concurrent fixture timeout; the supported rerun passed without changing fixtures or baseline.
- Eight affected legacy lifecycle/acceptance/archive/world-map suites: 163 tests passed.
- Changed Phase 4 directories: ESLint passed with no findings.
- Migration boundary: PASS. Writer inventory: PASS, 203 writers, explicit new repository registrations. Existing dynamic native module import remains UNVERIFIED as before.

Corrected invariants: place `condition` is descriptive legacy data; enemy shared `conditions` are ordered literal labels (including the literal `legacy-condition`); NPC/PC singular `condition` has the existing condition vocabulary. Intermediate maintained action/prose is immutable per revision; current wording does not overwrite the accepted original. Empty alias strings preserve their source encoding. Retired enemy files are not a second current instance collection.

This evidence does not certify Package B/C, production storage replacement, quiescence, lifecycle publication, live smoke or final independent review.

Resumed mixed-field correction: a regression fixture proved that adopting `hp.current/max` dropped unrelated fields nested in the PC HP object. The field split now retains those annotations in the legacy remainder, merges canonical current/max into reconstruction and live reads, and independently rejects either adopted number in the remainder. Checked state planning preserves omitted annotations and emits no core health operation for annotation-only changes. Invalid/ambiguous health remains blocked. The source-byte comparison passes. This corrects a defect in the existing split without replacing the SQLite/adoption/transaction foundation.

November 24 verifier correction: failing negatives demonstrated that an orphan retained revision (even with matching FTS) or an invented empty commit (even with plausible audit/export metadata) could escape source-history reconciliation. The verifier now requires source justification for every retained revision, maintenance row and canonical commit, checks the parent chain and exact head version, and retains the original adoption ledger. The 19-test core suite and expanded shadow comparison tests pass. These source/test-proven fixes strengthen the existing Package A foundation.

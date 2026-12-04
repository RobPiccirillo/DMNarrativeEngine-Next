# Phase 4 authority operations — implementation in progress

**Phase 4 remains incomplete; real campaign conversion is disabled.** A single mounted router now serves adopted SQL gameplay, HTTP acceptance, hydration, checked manual/module fields and native backup operations. Never-converted campaigns retain their legacy path. Explicit host preview/shadow/prepare/convert/status/resume, direct new-empty initialization and quarantine/recreation endpoints exist; the application server leaves conversion disabled while disposable validation enables it. Startup never converts campaigns automatically. Transfer/copy/storage-key rename, schema-upgrade publication and complete recovery coverage still require closure.

The approved specification remains [the Phase 4 plan](plan/phase-4-implementation-plan.md). [The status report](eval/phase-4-status.md) identifies outstanding requirements. These instructions describe implemented development facilities, not an operator-ready adoption procedure.

## Private native storage

`server/db/liveCampaignDb.js` creates a new `live-campaign-v1` database with application ID `0x444d4e34`. Phase 2 retains its separate staging opener/application ID `0x444d4e32`; the vector database is unchanged. A live candidate is never a promoted staging artifact.

Creation is explicit and refuses an existing destination. Read-only inspection requires an existing database and validates schema history without creating or upgrading it. Writable reopen requires canonical campaign/adoption/incarnation/generation/nonce binding. Missing, corrupt, unsupported or inconsistent metadata closes adopted play; these helpers never rebuild from Markdown or select legacy fallback. Keep DB/WAL/SHM together for native recovery. The mounted router has a bounded connection cache and validates adoption/source/readiness evidence at open. The full Section T recovery matrix is still being implemented.

The checksummed initial schema stores typed narrative, working lifecycle, identity/control, presence, HP/barrier/conditions and item/holder rows. IDs are allocated with SQLite randomness inside an inserting transaction and encoded with the Phase 1 StableId implementation. Names, file keys, scene numbers, existing arbitrary IDs and staging IDs are not canonical identity sources.

## Import and evidence

`importCanonicalSnapshot` reads a sealed Phase 2 source snapshot, allocates a separate canonical campaign, records explicit source occurrences/mappings and extracts legacy remainders. It does not modify source bytes or enable gameplay. The independent verifier derives expected values from sealed source bytes and compares typed rows, hashes, mappings, original receipts, current prose and source-head binding.

Ambiguous identity/holders, conflicting mirrors, missing referenced places and unresolved/unacknowledged Phase 3 work block import. Pending drafts require explicit legacy resolution. NPC/place alias strings are preserved. Enemy display identity, HP/barrier and conditions split from encounter/tactical data. Inventory notes/keywords/importance and other approved noncore fields remain residual data.

Package A field/history reconciliation is implemented and covered by focused adoption tests, including intermediate wording maintenance, retained messages and duplicate-field negatives. This does not certify every production producer or the complete Package B/C lifecycle. Published adopted generations store checked noncore remainders separately from frozen source evidence.

## Commands and transactions

The private MutationService consumes full Phase 1 MutationCommand envelopes. Its host authorization callback defaults to denial; caller metadata does not authorize an operation. Completed logical outcomes are checked before current owner/epoch/version/currentness. Exact caller-key retry omits command ID from semantic equality; owner/epoch are execution metadata. Changed request semantics reject.

The transaction adapter combines supported core mutations, canonical head changes where applicable, provenance/change sets, dirty/FTS rows, original outcome, closed residual obligations and the entire core latch. Database triggers reject live core writes outside its command context. Transaction completion requires outcome and all six latches after a core write. Durable draft writes also latch and do not advance the fictional head.

Prewrite whole-core rollback increments the epoch. A retained latch prohibits true rollback after any new-owner write, including lifecycle writes. The retained SQL outcome store recovers imported legacy receipts. An adopted-legacy adapter now reuses the shared Phase 3 draft and acceptance workflows with SQL-owned operational records/outcomes and separate generation-local owner files. Checked state/collection operations retain SQL receipts and recover exact recorded file publications. Original source journals/files remain frozen evidence. The mounted prewrite rollback and retained-owner re-shadow/re-cutover paths are implemented and undergoing broader closure validation. See [current integration evidence](eval/phase-4/production-cutover-restore.md).

Residual effects conditionally publish sealed before/after bytes and recover an already-published step without rerunning producers. The shared Phase 3 coordinator uses these named native capabilities, including contained world-map preparation; extensions receive no generic transaction capability.

## Mounted backup and restore

Conversion/new-empty capability requires the explicit server opt-in `NARRATIVE_PHASE4_SQL_CORE=1`; it is disabled by default. `GET /api/authority/capabilities` reports availability. New-empty initialization is `POST /api/campaigns/:id/authority/new-empty` with `{ requestId, name }`, with `/status?requestId=...` and `/resume` under the same path. A failed initialization must resume the same request; it must not fall back to legacy creation. The immutable SQL genesis and sealed recovery artifact establish identity without historical import.

Prewrite rollback uses `POST /api/campaigns/:id/authority/rollback` with `{ requestId, freezeToken }` after a sealed drain. Inspect `/authority/rollback/status?requestId=...` and explicitly resume the same operation after renewed freeze acknowledgement. It retains SQL control and outcomes and does not copy SQL fiction into legacy files. A new-empty campaign has no prior legacy owner to roll back to. A retained first-write latch permanently prohibits true rollback.

`POST /api/campaigns/:id/authority/shadow/abort` explicitly aborts a published unwritten shadow. A later `POST /api/campaigns/:id/authority/reshadow` uses a fresh `{ requestId, freezeToken }`, retains canonical identity, captures the actual legacy owner, imports and independently compares it, and releases the freeze to legacy gameplay. Candidate reads remain unavailable. Status/resume use `/authority/operation`; prepare/convert use the new shadow request. Restart recovery rotates the freeze token and requires every renderer to drain again. No draft is auto-accepted.

For adopted campaigns, `POST /api/campaigns/:id/backup` creates a coherent native generation. The existing backup list/detail/label/delete URLs use incarnation-scoped artifacts. Labels are external metadata; deletion durably tombstones and quarantines the artifact without changing its sealed bytes. These operations do not latch the fictional core. Renderer requests must carry their current session and writer epoch.

Same-identity restore is explicit: prepare the campaign freeze, drain and acknowledge every required renderer, resolve acceptance/maintenance and seal the freeze. Then `POST /api/campaigns/:id/backups/:timestamp/restore` with `{ requestId, freezeToken }`. Inspect `GET /api/campaigns/:id/authority/restore/status?requestId=...`; retry through `POST /api/campaigns/:id/authority/restore/resume` with `{ requestId, timestamp, freezeToken }`. A restart requires explicit freeze resume and renewed drain acknowledgements before lifecycle resume; completed native proofs are repeated under the renewed fence. An interrupted operation must resume its original request identity, not start a second restore.

Restore stages a complete new generation, retains the displaced generation and consumed commands, rotates generation/nonce and advances epoch. It cannot clear historical first-write evidence. The restored snapshot supplies fictional state; exact displaced retries return their recorded result without reapplying it. Unseen commands with old currentness reject. SQL restored readiness requires both the displaced-generation and restored-generation native recovery proofs. The catalog publishes location/currentness; SQL retains authority/control. This implemented path is undergoing broader closure validation and does not make the remaining Phase 4 lifecycle complete.

## Backup and restore boundaries

Native SQLite backup, hashed supplied-member artifacts and actual isolated reopen are implemented for detached development roots. The evaluator makes original database, snapshot and legacy data paths unavailable during both pre-cutover and SQL-generation restore drills. These drills test the repository path; they do not certify production source/asset closure, renderer draining or catalog publication.

The restore repository can stage a native DB copy, retain displaced applied outcomes and prepared-command fences, preserve first-write evidence, reserve the displaced commit high-water, and rotate generation/nonce. Historical receipts remain historical; stale unseen commands reject. This is snapshot restoration, not copying SQL truth back into legacy files.

Mounted restore includes coherent generations, native source/assets, campaign/lifetime fences, renewed renderer draining, displaced-generation retention, native proofs and pointer-last publication. Full recovery of interrupted lifecycle operations with every original host path unavailable remains unfinished. Only disposable roots have been converted during validation; this is not a release certificate.

The storage catalog primitive is only a discovery/currentness fence. SQL owns stage, epoch, latch and owner. Missing adopted metadata/database and unexplained live material fail closed in catalog inspection. Catalog mutation is compare-and-replace under an exclusive token lease. Production cutover publication and a subset of startup/recovery states are implemented. Complete startup reconciliation, transfer/copy/storage-key rename/delete/recreate and copy-upgrade lifecycle remain unfinished.

## Development validation

Run `npm run test:phase4` for native/schema/import/transaction/replay/restore and static negatives. `npm run eval:phase4` repeats `phase-4-authority-v1` on synthetic 0/10/250/3000-turn fixtures. Generated identities/currentness are omitted only in the deterministic projection; visible hashes, owners, epochs, latch flags, bounded page sizes and query plans remain. Its success label is limited to its declared scope, including mounted host lifecycle scenarios as well as repository foundations. Phase 4 completion remains **INCOMPLETE**.

Private logs and timing samples go under ignored `.eval-output/phase4/`. Sanitized evidence is linked from the status report. No provider settings, credentials, vault contents, request dumps or real campaign content were used in this validation. The seven-input live smoke has not run because the production adopted gameplay path is unfinished; no endpoint-unavailability claim is made.

Phase 4C and Phases 5–11 are unchanged. There was no merge, tag, real-campaign conversion or independent agent review.

## Explicit quarantine, recreation and restore commands

With the development opt-in enabled, `POST /api/campaigns/:id/authority/delete` accepts `{ requestId, freezeToken, storage }`. `storage` is the complete displayed canonical campaign/adoption/incarnation/generation/nonce binding. The service drains both sessions, proves a native recovery artifact, closes the locator and quarantines the full campaign root and exact original flat source files. Status is `GET /authority/delete/status?requestId=...`; retry/recovery is `POST /authority/delete/resume` with the same binding and renewed freeze token. No request auto-accepts a pending draft. Shared assets are retained, and original/quarantined bytes remain available for explicit recovery.

Reusing a deleted key requires `POST /api/campaigns/:id/authority/recreate` with `{ requestId, name, deletedIncarnation, assetDisposition: "preserve-shared" }`. It verifies the retained deletion/tombstone and creates fresh direct SQL identity/currentness. Old outcomes/control never attach to that filename. Status/resume are under `/authority/recreate/status` and `/authority/recreate/resume`. The first-party campaign deletion UI uses the same native service; a never-converted campaign keeps its legacy delete behavior.

SQL-generation restore uses `POST /api/campaigns/:id/backups/:timestamp/restore` with `{ requestId, freezeToken, storage }`. The complete displayed `storage` binding is required by the public API. Status is `GET /authority/restore/status?requestId=...`, and explicit recovery is `POST /authority/restore/resume` with `{ requestId, timestamp, freezeToken, storage }`. Status returns old/new bindings and the effective renewed freeze token. A receipt for a completed restore is historical evidence if a later generation or replacement instance is current; it cannot install that old result into the new instance. The first-party backup dialog drains renderer sessions, seals the freeze and uses these native routes. It discloses that post-backup changes leave the active campaign and preserves the displaced generation. Adopted-legacy snapshot restore remains implementation work; it does not fall through to legacy restoration.

The schema-copy repository capability supports checksummed prefixes 20/21 only and applies the approved remaining migrations on a second native copy after a retained native recovery snapshot. Normal gameplay opens reject older schema. Direct caller-supplied writable upgrade mode rejects. Full host-owned upgrade artifact/proof/publication is not yet an operator command; this primitive is not a completed upgrade procedure.

## Recovery discovery

`GET /api/campaigns/:id/authority/recovery` is a read-only operator report, mounted before gameplay middleware. It lists checksummed host request IDs/stages for initialization, conversion, rollback, restore and deletion, including historical incarnations and renewed-freeze requirements. It reads SQL control/adoption/readiness through a read-only repository capability; it cannot replay effects, open readiness, repair metadata or choose legacy as a fallback. Use the existing operation-specific status/resume command with the discovered request ID. The report does not grant permission to play a closed campaign.

Missing/corrupt DB, missing catalog/control/portable/genesis/readiness, nonce mismatch, unexplained old-sidecar drift and invalid receipts return explicit blockers. Known old schemas report that upgrade is required while gameplay stays closed. A matching retained v1 sidecar is historical input; SQL owns control. Original global evidence absence does not make the legacy route authoritative. Native SQLite may create empty WAL/SHM housekeeping files on read-only open; inspection preserves database bytes and every nonempty WAL, and never removes WAL files to obtain a passing result. Complete missing-evidence reconstruction and upgrade publication remain separate unfinished operations.

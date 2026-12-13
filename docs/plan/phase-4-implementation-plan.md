# Phase 4 implementation plan — transactional canonical core

Planning only. No runtime implementation, live conversion, provider run, baseline update, merge, or tag is authorized by this document. Prepared against `main` at `da21eec3c5ed1bb161787fc3da9bf75a04b4058a` (`phase-3-complete`), November 19, 2026; the working tree was clean before this plan was added.

The authoritative scope is [roadmap 003, Phase 4](../architecture/003-implementation-roadmap.md#phase-4--transactional-canonical-core), constrained by [architecture 002](../architecture/002-target-architecture.md). Preserve **4A1, 4A2, 4A3, 4B1, and 4B2** exactly. These are readiness gates culminating in one per-campaign cutover, not separate authority migrations. **Phase 4C — Narrator Direction is a separately headed successor with Phase 4 as its prerequisite. It is deferred from this implementation session**, as are Phases 5–11. This distinction follows the roadmap's phase table, dependency graph, and separate acceptance sections; it is not a reason to omit any core Phase 4 requirement.

Observed behavior below describes current source. Proposed names, tables, paths, API details, and protocols are implementation decisions for approval with this plan, not claims that those facilities already exist. Historical status documents preserve earlier branch/review stops; the current merged source and completion tag establish the inspected baseline.

## A. Phase 4 roadmap acceptance matrix

Read this matrix before the implementation design. P1 = Phase 1 contracts/control/inventory; P2 = Phase 2 capture, staging, independent verification and restore; P3 = exact drafts, acceptance journal, checked writes and recovery. Proof identifiers refer to Sections W, AB and AJ. The source anchors following the matrix identify the observed seams.

| ID / exact milestone requirement | Current source behavior | Required behavior and implementation seam | Required proof | Dependency | Explicit deferral |
| --- | --- | --- | --- | --- | --- |
| R01 / 4A1: campaign, commit, turn, turn-revision, draft-revision, canonical-head, provenance, change-set, dirty-artifact, FTS-source schemas | Only operational staging tables exist; P3 working revisions/head live in JSON | Separate live schema and canonical repositories; Section F | DDL/checksum rollback, constraints, indexed queries | P1 identity; P2 native DB; P3 lifecycle | No later domain tables |
| R02 / 4A1: DB-enforced/indexed StableIds; DB-generated new IDs absent prescribed identity | P1 serializes IDs; P2 allocates disposable campaign identity; P3 IDs are compatibility references | Live DB allocation/validation, adoption mappings, scoped unique/FK constraints | Collision/scope/duplicate/import-ID tests | P1 identity | No filename/name/scene-ID canonicalization |
| R03 / 4A1: optimistic expected-head/version, idempotency, native indexed/paged reads; no live authority | Contract helpers and staging router exist; legacy gameplay reads arrays/files | Canonical repository transactions and keyset pages, hidden behind legacy authority during gates | Stale head/version negatives, duplicate recovery, query plans | P1 router/replay; P2 transactions | No partial cutover or Phase 8 retriever |
| R04 / 4A2: exact four critical domains | PC/NPC/context/inventory/enemy fields have competing legacy writers | Identity/control, presence/location, shared health/conditions, consequential item ownership only; Sections C/F | Explicit field mapping, typed roundtrip and ownership uniqueness | P1 inventory; P2 snapshot | NPC processes, topology/travel and encounter records stay legacy |
| R05 / 4A2: shared-core ownership versus map/travel/enemy calculation ownership | Worldmap writes `currentPlaceId`; enemies writes instance HP/conditions | Host adapters send core commands; module remainders cannot contain competing current fields | Real bundled movement/damage parity plus bypass negatives | P3 private preparation; P1 commands | No ten-table map or five-table enemy typed migration |
| R06 / 4A2: import explicit state only from P2 snapshot; corrected-invariant reports | P2 retains opaque nodes/bytes and ambiguity findings | Typed importer reads sealed source bytes, independent typed reconciliation; conflicts block | Deliberately wrong mirror/holder/PC/HP/location fixtures; report dispositions | P2 source/restore principles | No prose extraction, guessed ownership or invented defaults |
| R07 / 4A3: typed validation, player provenance, full P1 envelope | P3 intentionally uses `LegacyAcceptanceCommand`, not canonical `MutationCommand` | Canonical adapters plus MutationService; Section H | Compiler negatives, forged provenance/capability, PC-agency fixtures | P1 contracts; P3 candidate | No generic command bus granted to mods |
| R08 / 4A3: central router for every authoritative read/write; cited read-only compatibility | Gameplay has no concrete router; P3 refuses authority sidecars | Router plus versioned legacy/SQLite adapters; Sections G/H | Read/write route matrix, unsupported-owner/epoch and uncited projection negatives | P1 ContextRecord/control | Global frontend cache completion stays 5E |
| R09 / 4A3: shadow acceptance transaction comparing head, critical changes, provenance, dirty markers | P2 is offline staging; P3 only commits files | Captured legacy acceptance projects into disposable candidate; Section L | Divergence, failed/late shadow, dropped command and independent compare | P2 verifier; P3 recorded effects | No authoritative dual writes or new inference |
| R10 / 4A3: failure every write boundary; unauthorized/retired mutations reject | P3 real-process tests cover file journal, not SQLite gameplay | SQLite transaction probes, route capabilities and source-specific gates | W matrix, transaction-prefix kill tests | P1 latch; P3 fault practice | Hostile arbitrary native JavaScript remains unverified |
| R11 / 4B1: source quiesce, final snapshot/import, blocker review, integrity, backup, isolated restore/source comparison | Offline P2 drill exists, no live-current cutover | Full rehearsal on representative disposable copies | Source removal, real restore, exact manifest/state/head comparison | P2 capture/drill; P3 drain | No real campaign authority in rehearsal |
| R12 / 4B1: first SQLite acceptance atomic; router, projections, exports, failure rehearsal | No gameplay SQLite implementation | Run production services against detached fixture, then crash/reopen | Exact revision + critical state + outcome + latch all/none | R01–R11 | No simulation-only substitute for native DB |
| R13 / 4B2: freeze/final consistent snapshot/import; clear blockers; switch evidence and every declared critical domain together | All gameplay is legacy | One control-set transaction and publication fence; Sections K–N | Frozen writes denied; stale verification denied; all owners switch together | All earlier gates | No individual narrative/health/location cutover |
| R14 / 4B2: recovery artifact actually restored before first post-cutover turn | P2 proof concerns snapshot eligibility only | Verify pre-cutover recovery plus cutover-generation live recovery drill; keep play gate closed | Isolated reopen validates binding, head, state, outcomes, assets and control | P2 independent restore | No proof by backup existence alone |
| R15 / 4B2: legacy writes stop immediately; retired routes reject; all reads use router | File routes/whole saves still live | Freeze switched source files; route new commands/reads; split legacy remainders | Hash-preservation and old-client raw PUT/append/delete negatives | P1 inventory; P3 guards | Preserve forensic sources; no Phase 11 wholesale deletion |
| R16 / 4B2: Markdown/state exports generated from SQLite | Markdown and state messages are acceptance targets | Read-only generated exports with source commit/version; Section P | Lossless prose/hash export, projection failure/retry | P3 exact text/assets | No second narrative authority |
| AC01: one SQLite acceptance transaction: exact revision/hash, successful critical changes, provenance, dirty markers | P3 whole-file recorded group, not cross-file transaction | Section J transaction | SQL failure at every statement; simultaneous reader sees before/after only | P1–P3 | Later legacy effects are recovery obligations, not claimed SQL-atomic |
| AC02: failure exposes neither partial narrative nor partial tracked state | File reconciliation can be interrupted | Required critical validation failure rolls back entire core transaction | Invalid critical effect among otherwise valid effects commits nothing | P3 frozen group | Optional invalid model suggestion need not invalidate usable prose |
| AC03: one 4B2 transition, no authority during 4A1–4B1 | Current phases honor legacy boundary | Campaign core control-set invariant | Mixed-stage DB rows rejected; rehearsals cannot publish bindings | P1 transitions | No gradual per-core-domain rollout |
| AC04: switched legacy files unchanged after cutover | Many mixed files are routinely rewritten | Freeze original files, write residual nonmigrated fields elsewhere | Complete preserved-source byte manifest before/after play/lifecycle | P2 hashes | Nonmigrated remainders may change |
| AC05: current queries centrally routed to indexed SQLite; projections cite commit/version | Whole arrays/default fallbacks | Paged DB reads plus bounded cache and source labels | EXPLAIN/query count/window and stale-token tests | P1 ContextRecord | No full Phase 9 prompt redesign |
| AC06: unauthorized writers and retired routes fail closed | Source-specific P3 protections | Host capability validation and final sink guard | Legacy bypass, direct SQL/import and fake host-origin negatives | P1 gates | No universal static data-flow certification |
| AC07: proposals unnecessary and never bypass validation | Current profile permits post-turn inference; constrained suppresses it | Deterministic/explicit commands; optional proposals exact-revision-bound | No-provider tests and proposal rejection fixtures | P1L; P3 binding | No new proposal model call or mandatory JSON |
| AC08: actual recovery artifact restores same head/tracked state before next turn | Only staging proof | R14, fresh per-campaign proof bound to immutable artifact generation | Original paths unavailable during drill | P2/P3 recovery | No automatic inference during recovery |
| AC09: playable without vectors/background models | P1L already supports this legacy behavior | Same property through adopted routes/SQLite | Populated canonical turn with vector/model dependencies forbidden | P1L; P3 | No embedding-based authority |
| AC10: fixed 5–10-turn live smoke repeated at 4B2 | P0/P1L smoke exists; no Phase 4 run | Seven fixed inputs on disposable converted campaign, real DB acceptance | Environment/call/latency/private-prose evidence; Section AB | P0/P1L harness | No fabricated live result; no provider tuning |
| X01 / migration and compatibility: preserve hashes/order/IDs, unique active ownership/FKs, unconverted play, human-readable lossless Markdown | P2 source copies/P3 lifecycle transfers cover legacy only | Adoption ledger, typed import, legacy branch preserved and projection compatibility | Empty/populated/maintained campaigns, nonconverted regressions | P1–P3 | No automatic restoration into stale files after new write |
| X02 / recovery strategy: true rollback only before first successful new-owner write; afterward disclosed snapshot restore/fix-forward | Pure policy exists, no gameplay latch coordination | SQL control/outcome/latch, coherent restore generation; Sections J/O/U | Rollback succeeds prewrite; fails postwrite/restart/retire | P1 latch; P2/P3 restore | No SQLite-to-legacy merge |
| X03 / global rules: one owner; no extra normal calls; native bounded access/incremental FTS; recovery proof before retirement | Contracts plus legacy behavior | Apply these rules at this cutover, update writer scoreboard | Determinism/call gates, read bounds, static retirement | P0–P3 | Scale hardening is 11, not an excuse for whole-array new DB writes |

**Adjacent-phase dependency, not an additional Phase 4 acceptance row:** roadmap Phase 4C owns `narrator_profiles`, `narrator_directions`, scope/consume/expire commands, OOC factual-change pending UI, and active-direction queries. Keep existing Ask-GM/Phase 1L trusted-input behavior for this pass. Do not implement those tables or claim 4C acceptance here.

### Source register for the plan

Paths are repository-relative and verified in this checkout. Consult functions/types, not historical line counts.

| Evidence | Runtime or contract anchors |
| --- | --- |
| Identity, command, transitions, cited reads | `packages/engine/src/contracts/{identity,mutation,mutationVocabulary,authorityRouter,authorityTransition,authorityControl,contextRecord}.ts` |
| Current dormant sidecar | `server/lib/authorityControlStore.js`: `load`, `initialize`, `apply`; separate revision-checked JSON file, no atomic gameplay transaction |
| P2 native/schema/router | `server/db/campaignDb.js`: `openCampaignDb`, `transaction`, `migrate`, `integrity`; `server/db/migrations/001-staging.js`; `server/repositories/migrationStagingRepository.js` |
| P2 capture/reconciliation/recovery | `server/services/campaignMigration.js` and `campaignMigration/{snapshot,readers,sourcePolicy,verifier,recovery,artifact,assetReferences}.js`; `docs/phase-2-migration-operations.md` |
| P3 exact lifecycle | `draftLifecycleService.js`, `legacyDraftRepository.js`, `legacyAcceptanceJournal.js`, `acceptanceCoordinator.js`, `lifecycleValidation.js` under `server/services`; engine `draftLifecycle.ts`, `draftCompatibility.ts`, `legacyAcceptance.ts` |
| P3 host effects and private movement | `src/services/turn/acceptance/{runtime,prepareEffects,effectAdapter,recordedTurnInputs}.ts`, `worldmapPreparation.js`, `worldmapSource.json`; `server/services/worldmapAcceptedMovement.js`; the shared `createWorldMapRuntime` factory in `public/bundled-mods/worldmap/runtime.js` |
| Checked persistence and archive maintenance | `server/services/{managedStateSave,legacyArchiveMaintenance,legacyArchivePreparation}.js`; `server/lib/{acceptanceWriteGuard,durablePublication,legacyFieldPatch,writeLock,fileStore}.js`; `src/store/campaignStateTransport.ts` |
| Current reads/writes and lifecycle | `server/routes/{campaigns,archive,chapters,facts,timeline,transfer,backups,overworld,acceptance,lifecycle}.js`; `server/lib/{tableRegistry,modTableRegistry,locationTable,legacyAdoption}.js`; `server/services/{archiveService,archiveRepository,backup,legacyLifecycleTransfer}.js` |
| Frontend ownership and field definitions | `src/store/{campaignStore,campaignHydrator}.ts`, `src/store/slices/{campaignSlice,chatSlice}.ts`; `src/types/{gamecontext,character,location,campaign,archive}.ts`; `campaignInit.ts`, `import/importCampaign.ts`, `character/{migratePC,commitCharacterDraft}.ts` under `src/services` |
| Writer competition and enforcement | `docs/architecture/{writer-inventory.json,writer-inventory.md,extension-freeze.json,inference-inventory.json}`; `scripts/architecture/{check-writers,check-migration,phase3-lifecycle-boundary,worldmap-acceptance-boundary}.mjs`; `src/architecture/__tests__` |
| Optional/noncore behavior | `server/lib/vectorStore.js` (separate `embeddings.db`); `server/services/{acceptanceArchiveEmbedding,nlpPipeline}.js`; `src/services/ooc/{askGmHandoff,oocService}.ts`; `src/services/inference/historicalEvidence.ts`; bundled enemy `index.js` and worldmap `runtime.js` |
| Previous acceptance/limits | `docs/eval/phase-{0,1,1l,2,3}-status.md`; `docs/plan/phase-{2,3}-implementation-plan.md`; Phase 3 `operations-validation.json`, `final-evaluator-validation.json`, `final-closure-validation.json` |

## B. Current authority map

Current owner `legacy-runtime` below describes the aggregate legacy subsystem, not an assertion that each old writer already passes a central router. Runtime source confirms that the Phase 1 sidecar remains dormant and P3 rejects a present sidecar rather than switching authority.

| Domain | Current owner / truth / persistence | Semantic writers and reads | Preconditions / replay today | Phase 4 disposition |
| --- | --- | --- | --- | --- |
| Story acceptance | Host legacy acceptance; exact selected revision plus journal-completed effects; `<id>.acceptance.json`, archive/state/drafts | `pendingCommit` → acceptance runtime → mounted coordinator; publication/ack APIs | Candidate/hash/selection/head/storage scope; durable logical command/outcome; recorded effect group | Replace core file commit with SQL transaction; preserve semantics |
| Narrative evidence | Legacy Markdown `.archive.md`; accepted chat references and index | Coordinator, archive maintenance/service/repository; archive APIs/recall/UI | Byte versions, accepted head and maintenance records; old unmanaged paths weaker | SQLite accepted revisions/head sole authority |
| Messages/chat | Working/UI `.state.json.messages`; accepted prose also in archive | `chatSlice`, hooks, state saves; hydrator/chat/history builder | Checked state token protects managed markers/history; no general per-message command ledger | Accepted exchange and draft/revision data in SQLite; noncanonical UI/OOC messages remain legacy remainder |
| Draft/revision/attempt | Host `.drafts.json`; compatibility IDs under `campaignInstance` | Lifecycle route/service/repository and Retry/Swipe/Edit/Continue hooks | Immutable exact visible-text hash, selection/version, transition replay; streaming interrupted on reopen | SQLite working lifecycle, not canon before acceptance |
| Acceptance outcomes/head | `.acceptance.json`, high-water/head/commands/maintenance | Journal/coordinator/validator/guards | Original semantic bytes; historical retry before fresh-current checks; acknowledged publication | Import original outcomes; one SQL outcome authority |
| Campaign metadata/state | `.json`, `.state.json`; mirrors in Zustand | Campaign CRUD/init/import, context/profile setters, debounced saves | Managed save token/byte checks; generic metadata and never-managed saves lack canonical mutation contracts | Canonical campaign identity/head + critical fields migrate; other context/settings remain legacy |
| NPC | `.npcs.json`, PC in `context.playerCharacter`; NPCEntry identity/condition alongside processes | Manual/import/model writers, agency/pressure; ledger/context/commands read these | Managed acceptance excludes cooperating writes; array replacement otherwise | Identity/control and explicit condition migrate; goals/pressure/relationships/presentation remain legacy |
| Places and current location | `.locations.json`; `context.currentPlaceId/currentFeature`; `onStageNpcIds`; bundled map data | Location header/parser, movement/travel, location editors/worldmap; context/ledger/map readers | Frozen generation movement position and checked preparation; generic table/file guards | Core current presence/location and target identity migrate; place descriptions/topology/coordinates/travel stay legacy |
| Shared health/conditions | `context.characterProfileData.hp`, PC/NPC `condition`; enemy instances HP/conditions/barrier | Profile UI/scan, NPC setters; enemy native `spawn/update/applyEnemyDamage`; prompt/module readers | Mostly last-writer arrays/mirrors; no verified entity-to-enemy shared ID binding | Typed core resource/condition owner; host-mediated enemy split required now |
| Inventory | `context.inventoryItems`, slice mirror; old inventory string | Manual items, proposal/tool/pending operations, optional scans; UI/bookkeeping/prompt | Item IDs are legacy; no canonical holder FK; acceptance capture/checked state mitigates races | Typed item/holder/quantity/equipment ownership; old notes remain evidence |
| Relationship memory | `.relationship-memory.npc-to-{mc,npc}.json` | Manual editor plus model post-turn track; dedicated store/API reads | Source/hash guards during acceptance; no canonical belief semantics | Legacy evidence, Phase 6; no interpretation/import into core truth |
| Chapters/index/entities | `.archive.chapters.json`, `.archive.index.json`, `.entities.json` | Editorial APIs, seal/refit, read repair, NLP and entity merge | P3 maintenance explains accepted changes; derived arrays may be regenerated | Index/evidence projections from SQL; editorial chapters stay legacy; extracted entities not canonical entity registry |
| Facts/timeline/divergence | `.facts.json`, `.timeline.json`, `.divergence.json` plus context | Extractors/manual editors/read repair | Legacy provenance and managed guards; no epistemic authority | Remain legacy semantics, route evidence refs through adopted mapping |
| Custom/first-party tables | `.mod-*.json`, retained enemy legacy suffixes, `.overworld.json`, `.migrations.json` | Host table registry/mod facades/native callbacks; hydration may adopt older files | Per-file writes, P3 checked acceptance capture; generic module data not typed domain authority | All noncritical contents remain legacy; carve out shared core fields without migrating table packages |
| Operational authority sidecar | `DATA_DIR/authority/<storageId>.authority.json` | Explicit `createAuthorityControlStore`; gameplay deliberately refuses it | Revision+lock+fsync/rename; strict stages and irreversible latch; no gameplay/outcome atomicity | Import/check old evidence; adopted control lives in same campaign DB; sidecar ceases routing authority |
| P2 staging | `migration-staging/<artifact>/work/campaign.sqlite`, sealed snapshot/reports/backups | Offline CLI/artifact-only repository | Marker `0x444d4e32`, staging schema 1, operational command outcomes; disposable import-copy ID | Remains staging; never opened as live authority |
| Derived/vector/media/lore | `embeddings.db` (3 vec0 families + metadata), indexes, external assets, lore/rules files | Embedding/NLP/media producers; lexical/vector/context retrieval | Versioned optional indexes; not transactional truth; source guards for P3 deferred recall | Keep separate, optional and rebuildable; retain assets/lore in backup closure |

The inventory's eight competition groups are `archive-editors`, `chapter-editors`, `derived-assertions`, `health-overlap`, `inventory-writers`, `npc-writers`, `presence-writers`, and `relationship-memory-writers`. Their phase labels are historical migration scheduling, not permission to postpone R04/R05: move **shared** health/inventory/presence fields in Phase 4 even where an entry says 5A/5C/5D; leave the producer's other fields scheduled for that later phase. Treat the 184-writer count in the P3 status as baseline evidence, not runtime authorization.

## C. Exact Phase 4 target domains

Adopt one atomic **core control set**: `narrative-evidence`, `draft-messages` (only lifecycle/accepted exchange ownership), `identity-control`, `presence-location`, `health-conditions`, and `inventory`. Add `health-conditions` as a precise split of the inventory's broad `character-state`; do not migrate all character state. SQL owner IDs are `sqlite.canonical`, `sqlite.lifecycle`, `sqlite.identity`, `sqlite.presence`, `sqlite.health`, and `sqlite.inventory`. These names are proposed validated vocabulary; old `legacy-runtime` remains the aggregate pre-cutover owner.

All members share cutover verification/generation and cross together. Any first authoritative new-owner mutation in this set latches **every member** in the same transaction: true rollback of only the still-unwritten members would break the coherent-core invariant. Retire them as a set after that latch. Imports and shadow projections before cutover do not latch.

| Domain and exact field boundary | Explicit legacy source → SQL target | Commands / version / first-write / retirement |
| --- | --- | --- |
| Narrative + active head | Lossless archived user/assistant bytes, P3 selected revisions/maintenance/head → turns, revisions, commits, head | `story.accept`; bounded `narrative.edit-wording` preserving history; exact head/hash/selection; core latch; old append/chat-history mutation rejected |
| Draft lifecycle | Attempts, immutable revisions/lineage, selected/displayed refs, source action, generation movement context, transitions → lifecycle tables | `draft.begin/finish/select/edit/interrupt/discard` adapters; expected lifecycle/selection versions and original operation key; any persisted post-cutover lifecycle mutation latches core |
| Identity/control | PC record location in `context.playerCharacter`, explicit NPC rows, place IDs, actual enemy instance occurrences, item holders → entities/control/adoption aliases | `entity.create/update-identity/set-control/tombstone`; record version, current-user ownership proof; no guessed PC/NPC merges; latch on mutation |
| Presence/location | `currentPlaceId`, `currentFeature`, explicit `onStageNpcIds`, mechanically used explicit entity position → presence | `presence.set` / `SetPresence`; exact entity/presence versions and action/effect provenance; no location from free-text `region/haunt` or incidental names |
| Shared health/conditions | Explicit PC stat-block `hp.current/max`, PC/NPC `condition`, concrete enemy instance `currentHp/maxHp/currentBarrier/maxBarrier/conditions` → typed health resources and conditions | `health.set/apply`, `condition.add/remove`; finite numbers, resource bounds, version, validated cause; no condition parsed from NPC `status`, traits or prose |
| Consequential inventory | Structured `inventoryItems`: ID/name/qty/category/equipped/status/locationTag plus explicit holder scope → items and active ownership | `item.create/update`, `inventory.grant/transfer/consume/equip`; exact rows/quantity/nonnegative checks, holder/location FK; unique active owner; no grants from prose alone |

Map current IDs to canonical identities only through D. The explicit enclosing **player inventory collection** is evidence of its existing inventory scope; bind to a unique explicit PC when available. With no PC, preserve a typed campaign-inventory/container holder, not an invented person. Opaque `locationTag` is retained as a bounded compartment label; only an explicit verified ID reference establishes a different entity/place holder. Conflicting sources/ambiguous holders block adoption for that campaign. Import all structured item rows to avoid silently guessing which ones are consequential; do not extract items from kit strings/loot prose.

An enemy instance occurrence gets its own entity unless an explicit, verified identity link says otherwise. `templateId`, display name and matching HP do not prove that an instance is a known NPC. A template is a definition, not a live entity. Shared health includes barrier where current mechanics uses it as a health resource; arbitrary enemy `resources`, cooldowns, initiative, temporary tactical modifiers, threat, spawn/config/resolution records remain legacy. Do not duplicate HP in the retained enemy remainder.

Core identity holds canonical ID, kind, display name, aliases, controller and tombstone, with explicit place anchors needed as presence targets. Place descriptions/features/connections/coordinates and NPC appearance/voice/personality/goals/pressure/relations stay legacy. PC name aliases that really denote the same record become read-only identity projections; class/level/traits/stats/MP remain legacy unless explicitly used as an adopted health resource in the reviewed field manifest. The initial resource allowlist is HP and enemy barrier; do not widen it implicitly.

For every row above: initial import is a fresh sealed snapshot; compare by explicit semantic fields, source bytes and mapping; use router-only indexed reads; SQL writes use H/J; outcomes use I; cutover requires all M proofs; rollback is O; retirement is P. This common protocol is mandatory for every member, not an optional shortcut.

**Still legacy after Phase 4:** NPC processes/goals/drives/pressure/relationships/factions, reference lore/rules, characterization beyond identity/control/shared condition, quests/clocks, Arc tables, enemy definitions/encounters/tactical fields, map/topology/travel/discoveries/geometry, editorial chapters, facts/timeline/divergence semantics, relationship memory, pins/noncanonical messages/presentation, narrator settings/temporary OOC guidance, custom extension tables and media. Draft revisions and accepted chat evidence do migrate; that does not migrate arbitrary chat text into fiction.

## D. Canonical adoption design

Create a versioned **adoption ledger in the live candidate DB**, with an immutable sealed export in the recovery artifact. Allocate one new root-scoped campaign StableId for a previously unadopted campaign. Record the *decision* binding that ID to the verified source manifest, storage incarnation, P3 `campaignInstance`/storage token/head where present, tool/schema versions, source file hashes, and reviewed mapping decisions. Neither filename nor P3 instance alone establishes canonical identity. Never reuse P2's `migration.import-copy.v1` campaign ID as live identity.

Each `identity_adoptions` row binds `(source manifest, source family, immutable source version, locator/occurrence, compatibility reference, kind)` to one canonical StableId. Unique constraints prevent one locator from pointing at two IDs. Multiple source representations may bind to one canonical ID **only** with a recorded explicit relationship/mirror proof; resemblance is insufficient. Repeated identical IDs in different occurrences stay distinct until resolved; conflicting same-ID occurrences block. Valid-looking `sid:` strings without the independent adoption binding also block. Freeze a ledger digest/version at cutover; later new-source aliases append with provenance, never edit the adopted mapping in place. Corrections require a reviewed superseding mapping record, not name matching on startup.

For existing P3 accepted turns, bind selected draft/revision/turn compatibility refs, unique source/assistant messages, archive scene occurrence and journal outcome together; verify exact original accepted hash plus any completed maintenance lineage. Pre-P3 scenes receive newly allocated canonical turn/revision/evidence IDs tied to ordered byte ranges; label origin `import`, not fabricated player-command or model provenance. Message IDs, padded scene numbers and chapter numbers remain compatibility aliases. Distinct maintained revisions retain original receipts and current revision lineage.

Persist **independent local discovery evidence** outside campaign fiction in a small versioned catalog at `DATA_DIR/authority/storage-bindings.json`, using durable compare-and-replace under its own lock. Each entry binds a filesystem-safe storage key/incarnation to canonical campaign ID, opaque live-root key, immutable adoption digest, published storage generation, and lifecycle phase (`legacy-known`, `adopting`, `ready`, `restoring`, `quarantined`, `deleted`). It carries no fictional values or per-write latch. Absence of a DB/sidecar is never sufficient to choose legacy. A catalog entry is explicitly established for known old campaigns during a no-adoption-marker inventory; conflicting live directory/portable metadata/sidecar/catalog evidence blocks classification. Never silently recreate a lost catalog over existing adopted material.

The catalog is the durable **outer fence** and locator, not a second domain owner. Once it says adopted, SQL controls the core stages, epochs and latch. `campaign.json` in the live root independently carries portable canonical identity/adoption digest/format; its generation pointer must match catalog and DB. Mismatches close the campaign. Sidecar v1 is preserved as import evidence; adopted gameplay cannot call its `apply` or derive authority from its absence. Never initialize dormant v1 sidecars for shadow gameplay: current P3 rejects them.

Restore keeps portable canonical identities/mappings, creates a fresh storage nonce/currentness generation, and records parent backup digest. Transfer preserves identity only for an explicit continuation import with no conflicting active binding; duplicate/copy allocates a new campaign scope with a complete ID/reference rebind map and retained foreign historical provenance. Rename never edits canonical IDs. Deleted incarnations retain a local tombstone so reused filenames cannot attach old control/replay state. These decisions must round-trip in lifecycle manifests (U/V).

## E. Live SQLite architecture

Use a **distinct, newly built live database**, never promote or mutate the P2 staging DB. Proposed layout:

```text
DATA_DIR/
  authority/storage-bindings.json       # operational discovery/fence only
  campaigns/<legacyKey>.*               # preserved switched sources; unswitched files
  live-campaigns/<opaqueRootKey>/
    campaign.json                      # portable identity/format/generation metadata
    generations/<generationKey>/
      campaign.sqlite                  # sole core transaction boundary
      legacy/                          # only mixed-file nonmigrated remainders
      assets-manifest.json             # hashes/allowed external asset bindings
    exports/                           # read-only, source-version-labelled outputs
    backups/                           # sealed coherent artifacts
  migration-staging/.../work/campaign.sqlite  # unchanged P2 disposable format
```

Opaque root/generation keys are safe filesystem keys, never raw encoded StableIds. Register the new live root in server/Vite static-deny and restore-root overlap guards; neither DBs nor recovery artifacts may become public web assets. Existing asset URLs may use the P3 alias mechanism; do not rewrite accepted prose to change an asset path.

Create `server/db/liveCampaignDb.js` with explicit `create-candidate`, `open-live`, `inspect-readonly`, `upgrade-copy` modes and a separate live migration directory. Live `application_id = 0x444d4e34` and role `live-campaign-v1` distinguish it from staging `0x444d4e32` and vectors. Schema version starts at 1 with a separate checksummed migration history; reuse reviewed low-level transaction/checksum techniques, not staging bindings/tables/opener permissions.

Binding checks require campaign ID, adoption digest, storage incarnation/generation, schema role and coherent control-set generation. Enable/check foreign keys, WAL, FULL synchronous and finite 5,000 ms busy timeout on writable handles, as P2 already does; unsupported WAL/durability configuration fails before writable publication. Native `BEGIN IMMEDIATE` transaction callbacks are synchronous and reject thenables. No provider/filesystem awaits inside the SQL transaction.

One cached server-owned handle per open campaign generation, with bounded idle/LRU closure; close before restore/delete/schema swap and on server shutdown. Read-only inspection requires an existing file and does not create/migrate. Normal open validates marker/history/bindings, performs `quick_check` and FK checks; full integrity is required at import/cutover/backup-drill/schema migration and on suspicious faults. Preserve WAL/SHM for native recovery; never delete them to make open succeed. Busy returns a retryable conflict without relaunching semantic work. I/O/integrity failures close writes and surface a typed recovery state.

Startup never creates a missing adopted DB or repairs it from Markdown. P2 artifacts are neither discovery candidates nor fallback DBs. Live schema changes use the backup/copy/verify/publish protocol in X. See T for recovery and U for cross-file generation publication.

## F. Schema/repository design

All authoritative SQL tables have campaign scope (one campaign DB still enforces it), typed semantic columns, row/content version, originating commit/change-set/provenance where applicable, and composite FKs that cannot cross campaign. StableId PKs are TEXT with indexed uniqueness, kind/campaign validation and immutable identity. New IDs are generated **inside the inserting SQL transaction** using SQLite `randomblob` keys and a registered pure StableId encoder/validator; host constructors serialize/validate, not guess identity. Imported IDs use the frozen adoption map. Monotonic INTEGER commit sequence is separate from opaque StableIds; never reuse committed sequences after history changes.

| Tables | Identity/content/relations and lifecycle | Preconditions and required indexes |
| --- | --- | --- |
| `campaigns`, `campaign_storage` | Singleton canonical campaign; display metadata reference, schema, adoption digest, storage incarnation/currentness nonce, play/recovery gate | Campaign PK; exact storage generation; one current storage row |
| `identity_adoptions`, `adoption_sources`, `adoption_decisions` | Append-only mapping/source hashes/byte locators/compatibility refs/import-tool versions and explicit conflict decisions | Unique source-version+locator+kind; indexes both canonical ID and compatibility ref; no overwrite API |
| `commits`, `canonical_head` | Ordered commit sequence, parent, kind (`import`, `acceptance`, `tracked-change`, `maintenance`), evidence ID, provenance; head/current content version | Single head CAS; parent/scope FKs; commit sequence and evidence indexes; no branch model |
| `turns`, `turn_revisions` | Canonical turn, source player action and exact visible user text; immutable narrator revision text/hash, selected draft link, acceptance commit/order; original/current revision links | Unique active accepted revision per turn; `(campaign,accepted_commit)` paging; exact P3 `hashStoryVisible` verification; immutable accepted originals |
| `draft_sets`, `draft_attempts`, `draft_revisions`, `draft_selection`, `draft_transitions` | Exact P3 lineage/attempt status/kind/abort text, expected head, source message aliases, immutable text/hash, generation movement context, selected/displayed IDs and selection version; operation receipts | `(campaign,set_id,ordinal)`; active-set partial unique; revision/attempt/parent FKs; operation-key unique; bounded revision browsing; no per-token writes |
| `entities`, `entity_aliases`, `entity_control` | Stable character/place/container/live-instance identities, name/aliases, explicit type; PC/human/engine controller distinction and source bindings; tombstones preserve refs | Entity kind/control checks; at most one primary PC where current feature requires one; alias lookup index not uniqueness-by-name; expected entity version |
| `presence` | Per entity current explicit place FK or unknown/null, feature, explicit on-stage status, source turn/effect; no route/progress geometry | Entity PK; `(campaign,place_id,on_stage)` index; exact row version; absence/unknown preserved, not inferred absent |
| `health_resources`, `conditions` | Typed resource enum `hp`/`barrier`, finite current/max; condition code/value and explicit bounded label, active/ended commit; NPC condition enum retained without fabricated HP | `(entity,resource)` unique; active condition indexes; bounds validated; ended condition history retained; exact row version |
| `items`, `item_ownership` | Stable item ID, label/category, explicit status/equipment/compartment, quantity; holder enum entity/place/campaign-container with matching FK, active interval/tombstone | Unique active ownership per item stack; `(holder,item)` and active-item indexes; nonnegative finite quantity, versioned transfer; no opaque authoritative inventory array |
| `provenance`, `change_sets`, `change_set_records` | Origin, writer/actor/source/turn/revision/evidence refs; successful typed command kind/domain, commit, affected record IDs and resulting versions | `(commit,domain)`, `(domain,record_id,commit)` and source-reference indexes; no full universal before/after event stream |
| `domain_authority`, `core_transitions` | Typed stage/owner/epoch/verification/prepared/latch per domain; single core control-set transition/generation/readiness/recovery-proof binding | Stage constraints match P1; atomic set checks; immutable first-write commit/command reference; no latch-clear API |
| `command_outcomes`, `command_aliases` | Logical campaign/domain/mode/key PK; semantic format/exact canonical bytes/digest; original result/version/applied owner+epoch; currentness and publication disposition separate; P3 historical aliases | Logical identity unique independent of epoch/owner; `(command_id)` lookup; imported legacy-key alias unique; indexed page of outcomes, never whole-journal rewrite |
| `acceptance_preparations`, `legacy_effect_batches`, `legacy_effect_steps` | Exact frozen candidate/input versions/hash/closed operation bytes; required legacy target before/after versions, applied/blocked status and acknowledgement | Unique acceptance key and `(batch,step)`; pending-status index; typed columns for critical binding/status; JSON/base64 allowed only for bounded retained P3/nonmigrated operation payloads |
| `dirty_artifacts`, `fts_sources`, `canonical_fts` | Artifact kind/key/source commit/version, dirty/completed watermark and errors; FTS source row identifies canonical revision/hash/active status; FTS5 index is rebuildable | Artifact PK, dirty-work index; source unique and commit/revision indexes; incremental FTS insert/update in core transaction; rebuild is optional deterministic work |
| `narrative_maintenance` | Existing wording edits become immutable superseding revisions with original hash/receipt and new head; affected turns; destructive history actions require explicit retained tombstones/recovery rules | Exact head/turn versions, source command and dirty refs; original acceptance/outcome immutable |

No narrator-direction, epistemic, NPC-process, arc, enemy-encounter, map/topology, rewind-impact or unified-retrieval schemas. Do not type arbitrary extension payloads. The narrow legacy effect tables carry already host-validated P3 obligations; they are not a generic module transaction API or background model outbox.

Use `CampaignRepository`, `CanonicalRepository`, `DraftRepository`, `IdentityRepository`, `PresenceRepository`, `HealthRepository`, `InventoryRepository`, `OutcomeRepository`, and `AuthorityRepository` under `server/repositories/live/`. They are private capabilities of host `MutationService`/`AcceptanceService`; only readonly query capabilities escape. Normal reads use prepared indexed queries/keyset cursors pinned to source head/content/storage version. An aggregate compatibility response may assemble a bounded view, but cannot turn SQL into repeated whole-history/whole-ledger rewrites.

Define content tokens rather than leaving version generation implicit: immutable revisions retain the existing `story-visible-v1:sha256:...` hash; mutable domain rows increment an integer revision inside the applying transaction and expose an opaque `row-v1:<record-key>:<revision>` token; canonical head exposes `head-v1:<commit-sequence>`; working draft/selection changes use their own monotonically increasing lifecycle/selection counters and `draft-v1` tokens. Every accepted/tracked/wording-maintenance commit advances the one active canonical head; noncanonical draft edits and operational acknowledgements do not. Storage currentness/format epoch are separate checks, never substitutes for content versions. Restore may restore earlier fictional versions, but rotates currentness so old unseen operations still reject. Duplicate results retain the original tokens.

Do **not** replace P3's hash with raw SHA-256 of the text: `storyVisibleBytes` hashes the versioned serialized `{ schema: 'story-visible-v1', text }` encoding. Preserve that algorithm and Unicode/whitespace exactly. Imported raw-file byte hashes remain a different field. Current engine `DraftRef`/`RevisionRef`/`AttemptRef` and `validateDraftSet` are explicitly compatibility-only. Add a canonical lifecycle contract variant with scoped StableIds and the same pure lifecycle rules, plus explicit import/projection adapters; retain the legacy variant for unconverted campaigns. Do not cast StableIds to CompatibilityReferences or widen the legacy parser until it accepts either by accident. Add compiler/runtime cross-scope negatives and tests proving both variants preserve the same selection/hash/lineage behavior.

FTS source text uses accepted visible evidence only, never unselected drafts, reasoning or request dumps. Maintain affected source rows incrementally at acceptance/edit/tombstone; do not switch the current IDF/RRF/retrieval ranking in this phase. Raw archive bytes are preserved in the sealed source artifact; canonical text/hash is lossless at the selected-revision boundary, with byte-range evidence for legacy import.

## G. Read-path migration

The sequence is **legacy-only → legacy-primary with isolated shadow comparison → frozen comparison → SQLite-only authority**. There is no SQLite-primary/legacy-authority fallback stage. Before cutover, a failed candidate query may fall back to the authoritative legacy adapter and records a blocker; the returned ContextRecord cites the actual legacy source version, never a SQL commit it did not read. After cutover, a missing/corrupt core row is either an explicitly valid absent value or a recovery conflict, never a request to read old files.

Implement one server `DomainAuthorityRouter`/lookup service for reads and writes. Existing HTTP shapes are adapters, not alternate ownership decisions. Add typed read requests with domain, canonical/compatibility identity, expected storage generation and optional snapshot/version cursor. For unswitched domains the router selects the legacy adapter; adopted core selects only a read capability of the live repositories. A composed state/NPC/enemy response overlays SQL-owned fields with explicitly legacy-owned fields under the campaign serializer, and labels each part's owner/source version. No undocumented merge-by-precedence.

Redirect campaign hydration, draft browsing, accepted chat history, archive scenes/next-scene/index/open/export, character/inventory/presence selectors, enemy health reads, map current-location reads, and host mod facade reads. In particular, `campaignHydrator` must not run PC/inventory/source-file repair on adopted core fields. `getNPCLedger` normalization can still normalize unswitched presentation fields but cannot persist migrated identity/condition changes. Read repair cannot create canonical records.

For existing records, compatibility responses retain the recorded legacy locator/ID in old UI and prompt fields, with a separately typed canonical reference/version for commands. Translate it through the adoption map at the host boundary; never claim the old string itself is canonical. This preserves existing movement references, prompt bytes and message/chapter links without leaking encoded StableIds into old display text. New records receive durable compatibility aliases only where an old API needs one; aliases cannot collide or serve as ownership evidence. Keep source-version/canonical routing metadata outside the Story wire text unless that field was already part of the current prompt.

Serve accepted messages from SQL in bounded recent pages; map old message/scene aliases for existing UI references. Retained noncanonical messages/pins come from the remainder with explicit order references. Keep the current prompt assembly and retrieval API behavior via equivalent bounded projections; bulk archive export/search-index rebuild is an explicit streaming/batch operation, not a normal turn read. RRF/chapters may consume generated compatibility views until Phase 8; those views cite canonical source/version and cannot supply current health/location/inventory truth.

SQL transactions give a core snapshot; the application serializer pins the residual generation while composing mixed responses. Invalidate client caches on commit/head, domain version or storage generation change. Expired cursors reject/restart; do not splice pages from incompatible generations. Source labels remain inspectable in diagnostics without exposing campaign text.

## H. Write-path/mutation routing

```text
semantic producer → host command adapter → authority router
  → typed validation → authoritative repository transaction
  → durable original outcome + core latch → publication/cache invalidation
```

Use the entire P1 `MutationCommand`, including canonical campaign/command IDs, domain/kind, provenance, expected owner/format epoch/content version, idempotency, and applicable source/evidence references. Core acceptance is the `narrative-evidence/story.accept` parent command containing a **closed typed list** of applicable critical child changes and their exact row versions. Validate every touched core owner's current view inside the same transaction. Do not dispatch children as independent commits. Standalone manual tracked changes use their own commands and versions.

Allocate command identity/operation key when an action is prepared and retain it across retries. DB allocation returns a persisted preparation handle before a network acknowledgement can be lost; idempotent prepare requests recover the same command. For caller-key mode, preserve the original explicit key rather than generate a fresh one on retry. Capture timestamp, generation-time movement context, expected head, exact selected/displayed revision/hash, actor intent and source versions once; no retry-time reclassification of the semantic request.

New-application checks are: valid envelope; authenticated host capability for that operation; current storage scope; owner/epoch/writability; expected head/row versions; kind-specific rules and referential checks; exact revision/proposal binding. Caller-supplied origin/writer strings do not grant host or player authority. Bind player provenance to the actual current UI action/confirmation and controller; a model quoting player intent is insufficient.

For PC movement, retain the explicit-action/deterministic-consequence rules and generation-position stale-result protection. Model-originated voluntary PC goals, choices, actions, speech, opinions or control changes reject. External damage/conditions require an allowed validated mechanics/cause binding. Current-profile inventory/profile scans become nonauthoritative proposed changes to migrated fields, with explicit existing confirmation or deterministic validation; they cannot keep writing array snapshots. Do not introduce new model calls or infer state during recovery. Invalid optional proposals are retained/dismissed as noncanonical and do not destroy prose; a required critical command that fails validation prevents the acceptance transaction.

Introduce host-owned field adapters at `campaignSlice` context/PC/NPC/inventory/presence mutators, UI editors, tool/proposal acceptance, movement/travel, `prepareEffects`, table/mod facades, import/init and backend sinks. Client optimistic values are cache entries until a command result arrives; failure restores/invalidate/refetches rather than persisting the optimistic mirror. Adoption-aware debounced saves carry only unswitched fields. A raw old whole-state/ledger PUT containing migrated fields is rejected; the versioned adapter separates a legitimate UI edit into a typed command and a residual patch. Do not silently ignore a requested critical-field change.

For bundled enemy `setEnemyInstances`/spawn/damage/hydrate, the host adapter separates shared identity/HP/barrier/conditions from encounter-only fields. Module reads receive the joined projection. New instance creation allocates canonical entity/control/health through the host command and records the compatibility instance binding; no generic table write can establish shared health. Ordinary map/travel code retains its calculations but applies core presence via host commands. New place references required by a movement are host-validated core identity anchors; descriptions/geometry stay legacy. Generic custom tables do not gain these privileges by using similar field names.

## I. Replay/outcome durability

Use **one outcome repository**. Its logical key is campaign/domain/idempotency mode/command-ID-or-caller-key; owner and format epoch are execution metadata. Persist semantic format/version, exact normalized semantic request bytes plus digest, original result/value/content version and applied owner/epoch. Semantics omit only routing expectations, and in caller-key mode command ID, as P1 specifies. Provenance, payload, sources/evidence and expected content version remain significant. A digest alone is not sufficient equality evidence.

After basic structural validation and target storage/campaign binding, look up the historical identity and verify its **original semantic format** before current domain-support/owner/epoch/writability/version checks. Exact retries return the original outcome without producer dispatch, inference, native movement, RNG, ID allocation or mutation. Changed semantics return `idempotency-key-reused`. Historical lookup is also available read-only during prepared/retired/recovery states when its evidence is healthy; it does not reopen writes.

Import completed P3 journal commands, original semantic bytes, resulting legacy heads, accepted revision/hash, acknowledgement and maintenance evidence into this repository with `legacy-story-accept-v1` codec and an immutable legacy-key alias. Do not fabricate canonical command semantics for an old compatibility command. The adopted IDs resolve record identity, while the historical response retains its original value/version. Draft transition receipts import similarly. New commands use canonical codecs. Both routes resolve the same outcome authority; old aliases cannot dispatch a second acceptance.

Retain replay evidence indefinitely for Phase 4; pruning is later operational policy. Rollback preserves the ledger and the adopted identity/control DB even while current gameplay returns to legacy adapters. P3 legacy acceptance after a permitted rollback must consult that durable outcome authority and retain original keys; otherwise a rollback would reopen replay identities. This rollback adapter is part of Package B, not a promise to copy later SQL mutations into files.

Separate **semantic duplicate lookup** from transport currentness: an old storage nonce may recover a historical receipt, but cannot apply an unseen command. Restore keeps both target-backup outcomes and a local invalidated-command fence for outcomes/intents in the displaced generation. An exact already-applied request can be reported as historical/displaced, never re-applied into the restored fiction. An unseen request from an old storage generation rejects. A genuinely new action needs a new key and fresh preconditions. Do not namespace replay keys by restore generation to evade this rule.

## J. Atomic data/outcome/first-write-latch design

This coordination is required now. A post-commit call to `authorityControlStore.apply(mark-new-owner-write)` is forbidden: its independent JSON rename cannot be atomic with SQL. The smallest compatible redesign is to keep the P1 pure policy/strict state vocabulary and move adopted **live control rows into the same `campaign.sqlite` transaction as data and outcomes**. Retain v1 sidecars as immutable import evidence; any optional newly generated sidecar is explicitly a read-only diagnostic projection, never a rollback/routing decision source.

The first and every later core write uses this transaction (including a standalone identity/inventory command or durable draft edit, not just Story acceptance):

1. `BEGIN IMMEDIATE`; validate DB binding/currentness and look up original outcome.
2. For an unseen identity, verify core-set control generation, readiness, owner/epoch, expected head/rows and host capability. Recheck the immutable preparation/selected revision/hash/provenance and all required critical operations.
3. Allocate new DB identities/commit sequence where needed; insert the exact accepted revision/source action for acceptance, or the standalone changed rows. Apply all successful required critical changes and link the active linear head where applicable.
4. Insert typed successful change set/records/provenance, update FTS sources/index for affected accepted text, and mark deterministic compatibility/index/export artifacts dirty. Close the accepted draft and preserve immutable draft/attempt lineage.
5. In the same transaction, persist any closed required legacy effect batch and original preconditions (Q); insert the original accepted command outcome/result/version.
6. Apply `mark-new-owner-write` to **all core-set control rows**, recording the first successful command/commit only if unset. Assert no partial set/latch state. Commit once.

Any fault before COMMIT exposes none of the new core data/outcome/latch. After COMMIT all exist, even when the response is lost or legacy projection generation fails. Observers can see only a consistent before/after core snapshot. The latch is not a speculative intent, preparation marker, file-export watermark or successful acknowledgement. Do not acknowledge `accepted` before COMMIT.

Critical fields have typed columns and SQL constraints. JSON retained for a frozen original P3 request or nonmigrated effect payload does not become a critical-field store. Outcome payloads are bounded protocol records, not copied campaign arrays. Derived marker failures inside SQL fail the transaction; derived work failures **after** SQL preserve acceptance and mark retry/fault status.

## K. Authority transition lifecycle

Reuse `legacy → shadow → sqlite → retired`; `prepared` remains `shadow.cutoverPrepared=true`, not a new P1 stage. A campaign lifecycle freeze/play gate is an additional operational guard, not a second authority flag. Because pure `projectAuthorityView` would otherwise mark SQLite writable immediately, the concrete router must also require the recovery/readiness gate before any unseen gameplay command.

| Stage | Owner and reads/writes | Durable control/evidence |
| --- | --- | --- |
| Known legacy | Legacy adapters own all core reads/writes; no live candidate required | Explicit catalog never-adopted/incarnation evidence; no inference from missing sidecar |
| Shadow | Legacy remains sole owner; candidate receives import/recorded projection only; comparison never drives play | SQL control initialized from explicit legacy owner; verification digest bound to candidate/source head/versions; normal P3 code remains sidecar-free |
| Prepared/frozen | Core still legacy, but all cooperating campaign writes and new generation are blocked | Durable outer fence + core `cutoverPrepared`; final source manifest, verifier and recovery proofs; operational resume/abort only |
| SQLite, play-gated | All core members switch in one SQL transaction at strictly higher epoch; no gameplay writes yet | Durable SQL control-set transition; catalog/portable metadata publication; artifact/drill for this generation |
| SQLite, ready | Router reads SQL only; first successful new-owner mutation sets core latch atomically | Matching published generation/readiness proof; currentness nonce; old writer entry points fail |
| Retired | Same SQL owner/epoch; legacy routes permanently disabled for core | Allowed only with true latch; preserve original sources/hash evidence; reject reverse transition |

No v1 sidecar mutation runs in parallel with this lifecycle. If an old advanced sidecar claims authority without matching independently bound adoption evidence, stop with a conflict; do not interpret it as a completed Phase 4 cutover. A verified P2 snapshot reference alone is not a live readiness proof.

## L. Shadow synchronization

Use **one-time typed snapshot import plus ordered projection of durably recorded legacy operations, with final frozen recapture/reimport/reconciliation**. Shadow SQL is disposable and never the success criterion of a legacy write. This satisfies 4A3 without introducing permanent dual authority.

After a legacy acceptance/maintenance/core-affecting command has a durable original outcome, its host adapter appends an operational shadow invalidation/sequence record keyed by that original command/operation and source head/version. The shadow worker consumes frozen input/effect facts through the candidate transaction in source order, idempotently. It does not rerun Story, extractors, native listeners or domain math. It compares the candidate's intended canonical head, critical before/after values, provenance and dirty markers with an independently derived source view. A standalone whole-file legacy save marks the affected source dirty and requires a typed reimport/compare; do not pretend every pre-adoption legacy writer already has replayable semantics.

A failed shadow write does not fail an already authoritative legacy save. Persist/surface divergence/backlog state; missed notification is caught by independent source fingerprints/head/revisions, and status is never silently green. Process death after legacy commit but before notification leaves an observable manifest/head gap on reopen. Repair by exact projection replay where recorded, otherwise recapture/rebuild candidate; never guess missing critical changes. Unresolved source acceptance/maintenance still blocks migration.

Discard/rebuild invalidates candidate verification and restore proof. The final freeze produces a new complete sealed snapshot and independent typed comparison even when shadow backlog reports zero. Prior P2 artifacts or earlier green shadow runs cannot certify live currentness. There are no writes back from candidate to legacy and no ongoing authoritative mirroring after cutover.

## M. Quiescence and final verification

Make quiescence server-enforced, with renderer participation for unsaved work. Add a campaign operation coordinator around the existing `withCampaignLock`; use one consistent lock order: DATA_DIR lifetime lease → catalog/lifecycle fence → campaign serializer → SQL transaction. Do not hold a SQL transaction while awaiting a renderer, disk backup, provider or mod. A process-local promise chain alone cannot fence another server; preserve the existing exclusive DATA_DIR lifetime lease and exact-token stale-lease recovery.

Before prepared cutover: stop new normal generation/attempts; drain tracked requests and failed debounced saves through `flushAllPendingSaves`/`drainStateSaves`; cancel/revoke or await optional result writers; drain deterministic/background work; block ordinary map/manual/mod/maintenance/save routes; resolve and acknowledge P3 acceptances; resolve incomplete archive maintenance and storage transfers; ensure no backup/restore or migration operation owns the campaign. Pending drafts must be explicitly accepted or discarded by the user on the **legacy** path; do not auto-accept a selected sibling or silently drop an unresolved revision. Preserve discarded/unselected lineage in import evidence.

For two tabs, acquire the durable freeze first, then require each active renderer to flush/ack its write watermark, or visibly close/revoke its writable session. Recheck token/head at all cooperating sinks after async yields, as P3 already teaches. A disconnected renderer's stale requests are rejected by the fence/generation; unsaved memory cannot be claimed captured. If it cannot be safely flushed, keep migration blocked with the reason. No age-based assumption of quiescence.

After drain, capture the complete final source and asset set under the server's existing lifetime lease plus campaign fence. The current offline P2 capture acquires the DATA_DIR lease itself and cannot simply be called inside the live server. Extract a host-only sealed-byte capture capability accepting the already-owned lease/fence proof, without opening gameplay imports in the P2 CLI. Keep the offline CLI unchanged and independently test both acquisition modes. Re-enumerate/hash before sealing. Any changed source, backlog or fence generation invalidates verification and returns to shadow/frozen review.

The independent verifier must derive expectations from final preserved bytes, not importer rows/counters. Required comparisons:

- Source inventory/required assets, raw hashes/UTF-8/duplicate keys/safe numbers; no unknown criticality or unexplained temporary/control artifacts.
- Exact accepted user/Story order and visible text/hash, original and maintained revisions, unique accepted message bindings, active head/high-water mapping and no orphan selected revision.
- Complete unambiguous StableId/compatibility mapping, canonical scope and immutable adoption digest; PC/control uniqueness and no inferred identity merge.
- Explicit presence/on-stage/place references, unknown-versus-absent semantics, HP/barrier/condition values, item quantities/equipment/holder uniqueness; typed FKs and tombstones.
- All completed P3 outcomes/transition receipts/maintenance, historical semantic formats/aliases and resulting-head chain; no pending/unacknowledged acceptance.
- Core-set stage/epoch/latch coherence, frozen source token, candidate comparison watermarks, zero missing critical writes; required dirty/FTS-source markers.
- Preservation of nonmigrated fields and module descriptors/legacy remainders, plus asset closure and restore report bindings.

Report severity uses P2 informational/warning/cutover-blocking classes. Corrected-invariant findings explain conflicting writable mirrors/control/health; source remains intact. Operator resolution is an explicit source correction or evidenced mapping with a new snapshot/report, never a waiver flag or importer picking a winner. Actual integrity/FK and isolated restore checks remain separate proof steps.

## N. Cutover and first authoritative write

```text
verified shadow → durable freeze/prepared → final snapshot/import/verify
→ pre-cutover recovery artifact + isolated restore proof
→ one SQL core-set cutover commit (higher epoch, latch false, play gate closed)
→ publish matching portable/catalog generation
→ cutover-generation recovery artifact + isolated restore proof
→ SQL readiness gate opens → first authoritative mutation
→ data + original outcome + all core latches commit together → retire old routes
```

Cutover writes operational control/readiness metadata and adopts already-imported rows; it **does not accept a new Story or apply a post-cutover gameplay change**, so the latch remains false. Import may assign canonical IDs, but does not count as a successful live new-owner gameplay write. A new live draft/lifecycle write *does* count; test it explicitly before assuming rollback remains available until acceptance.

Keep the outer catalog fence in `adopting` from freeze through both proof steps. The SQL cutover decision is authoritative; catalog/portable publication cannot independently choose owners. If SQL commits and the catalog publication fails, startup inspects the recorded candidate/transition under that closed fence, validates the decision, and completes publication or performs permitted rollback with a higher epoch. It never opens legacy on a missing acknowledgement. If the fence exists but SQL never committed, resume final verification or abort to the untouched legacy source. No new turn is usable during either case.

The second artifact/drill proves the actual SQL-owned cutover generation, control and replay binding; the first guarantees a verified pre-cutover recovery point. They can share immutable source/object payloads, but have distinct manifests/proofs. Bind readiness to backup digest, canonical head, critical-state semantic digest, adoption/control/schema generation and final source manifest. If any gameplay/domain state changes before the gate opens, invalidate the proof. A recovery gate transition itself is operational, not a latch-triggering gameplay write; restore validates the proof's source generation and generates a new local currentness nonce before play.

Crash before first-write COMMIT: SQL rolls back data/outcome/latch; rollback remains possible. Crash after COMMIT/before response: historical outcome resolves the same command, latch stays true and true rollback rejects. Crash after COMMIT/during required legacy obligations: the committed core stays authoritative, recovery gate blocks further mutation until recorded obligations reconcile; never undo core to make legacy look current.

## O. Rollback semantics

| Boundary | Allowed action |
| --- | --- |
| Before shadow/cutover | Discard candidate; source remains sole authority |
| Shadow, including prepared | P1 `abort` restores legacy stage at the same epoch after verifying source preservation; invalidate candidate readiness, release freeze only when coherent |
| SQL cutover, before **any** new-owner core mutation | P1 `rollback` for the entire core set, strictly increasing every affected format epoch; retain canonical adoption, outcomes and transition history; reactivate preserved legacy source through routing |
| After any new-owner core mutation, including a durable draft operation | True rollback prohibited for every core member, even if the first write was not an accepted Story |
| After retirement | Fix-forward or explicitly disclosed whole-campaign snapshot restoration only |

Rollback never copies SQL changes into legacy. Freeze, verify no latch and matching cutover-source hashes, update the entire SQL control set/outcome decision atomically, then publish the legacy routing generation through the outer fence. Keep the DB for control/replay/adoption; a missing DB on a rolled-back adopted campaign is still a recovery failure, not a never-adopted campaign. Record the higher epoch in fresh command adapters; P3 legacy file handlers need an adopted-legacy mode because the present hardcoded epoch/sidecar-rejection logic cannot be used unchanged.

In that adopted-legacy mode, file representations regain fictional ownership, while the retained SQL operational outcome repository is the sole command-result authority. Reuse the SQL durable preparation/closed legacy-effect batches with P3 before/after application: publish intent and complete group, apply file targets conditionally, then complete the original outcome/head in SQL; a crash resumes the recorded group. The old `.acceptance.json` remains historical input, not a second active replay journal. Draft file operations use the corresponding guarded legacy adapter and retained operation receipts. No core `mark-new-owner-write` occurs while the owner is legacy. This is the existing P3 recoverable-file protocol with its operational ledger relocated, not a claim that legacy gameplay has become a SQL data transaction. Test a genuinely new legacy acceptance after rollback as well as historical retries, then fresh shadow/re-cutover.

Already completed historical commands return their original results across this rollback. Unseen stale commands fail current routing/version/storage checks. Reattempted migration uses the same canonical campaign/adoption history with appended source-version mappings, not a new identity minted from the filename. Latch-preserving snapshot restore is a separate lifecycle operation; it creates a new currentness generation, retains historical first-write evidence and cannot authorize an ordinary reverse transition.

## P. Legacy retirement/projection

Stop migrated legacy writes **at 4B2 commit**, even though the P1 `retired` stage cannot be entered until a successful new-owner write. A SQLite-stage campaign already rejects the old append/raw-save paths; `retired` records irreversible closure, not a grace period for dual writing.

Freeze original switched files and their manifest: archive, accepted lifecycle files, and mixed state/NPC/place/enemy sources containing adopted fields. Do not delete forensic bytes. To allow still-legacy gameplay without rewriting those files, create versioned **legacy remainders** in the published live generation's `legacy/` directory during final import. Remainders contain only nonmigrated fields and immutable compatibility record links. They have their own byte/content versions and use existing conditional file-publication semantics; they are not typed Phase 5 SQL models. Unmixed unswitched files may stay at existing paths through the legacy router.

For example, after conversion an NPC response joins SQL identity/condition with a legacy NPC presentation/process remainder; enemy instances join SQL entity/HP/conditions with legacy template/encounter/tactical remainder. A save must not write the joined object wholesale to either store. Preserve original `.entities.json` extracted-name entries separately from canonical `entities`; never treat an extraction merge as canonical entity adoption. Campaign discovery metadata is operational and can update through its metadata adapter; it is not accepted fictional evidence.

Markdown/state exports live under `exports/`, derive from a specific SQL commit plus explicitly labelled unswitched-domain versions, and preserve exact visible prose (including significant whitespace/Unicode and asset aliases). Incrementally invalidate/generate them; an export failure cannot undo acceptance. Human-readable source commit/version headers must not alter the canonical prose payload/hash. Operators may inspect/include frozen originals in backups, but runtime core queries cannot consult them after cutover.

Build archive-index compatibility rows from SQL turn/revision/order/hash and retained annotation inputs. Editorial chapter membership/title and existing summaries remain legacy, mapped to stable turn refs; derived scene counts/ranges/index views are generated from SQL plus editorial membership. Remove read-repair writes into frozen sources. Deterministic seal bookkeeping remains available using the legacy editorial adapter; do not add a chapter summarizer requirement. Legacy recall APIs read routed projections until Phase 8; current tracked facts always use core queries.

Startup checks existence and binding of required recovery/adoption evidence, not every full source hash on every read. A missing frozen legacy prose file after retirement does not lose SQL authority; report forensic-closure damage and block a new backup/drill that requires it, while allowing healthy SQL play if the sealed source artifact and required assets still satisfy closure. Unexpected changes to known frozen files produce an explicit integrity warning/quarantine for those files; runtime does not import them. Changes to adoption/control/required asset evidence or evidence needed for a still-permitted rollback close that operation (and writes if its current binding cannot be proved). No silent legacy fallback and no automatic overwrite of the forensic modification.

## Q. Phase 3 acceptance integration

Preserve the public lifecycle semantics: exact attempt/revision/visible hash, selected/displayed identity, edit-child lineage, retained aborted Continue text, generation-time movement context, frozen operation inputs, historical replay and install/ack. Replace the storage adapter rather than invent a parallel acceptance workflow. `pendingCommit`, Send/Exit/switch/startup drains must resolve through one router-backed AcceptanceService. The current coordinator's `authority()` rejection, hardcoded compatibility command creation, file target registry and whole publication need explicit legacy/SQLite adapters.

For converted campaigns, `.drafts.json` and `.acceptance.json` become frozen evidence, not continuing operational journals. Import completed outcomes, draft transition receipts, attempts/revisions, original/current head mappings, completed maintenance and source versions. An unresolved legacy acceptance or maintenance blocks cutover until it is reconciled and acknowledged under P3; malformed/unexplained partial state remains preserved and blocked. Do not convert a partial file journal into a presumed successful SQL acceptance.

Preparation remains outside the SQL acceptance transaction. Reuse the existing isolated effects and exact bundled worldmap preparation capability. Record immutable inputs, read versions, independent RNG streams/IDs and the complete closed effect plan durably before applying anything. In SQLite mode, typed critical operations replace corresponding file patches; **never** also write those fields into residual state/table files. Host validation rejects any overlap between critical operations and legacy target patches.

Nonmigrated deterministic NPC/pressure/Arc/travel/map consequences still require the P3 conditional-application guarantee. Store their closed operation bytes, original before/after versions, target allowlist and dependencies in the SQL legacy-effect batch. The same acceptance transaction commits core truth, original outcome, latch and the durable obligation to apply those recorded effects. Apply them afterward under the campaign serializer using recorded before/after reconciliation. A crash resumes recorded operations only; a changed target yields a typed conflict, closes further writes and requires explicit repair. Do not rerun a solver, listener, extractor or inference to reconstruct a sealed batch.

This is deliberately **not atomicity of later-phase legacy domains**. The guarantee is atomic narrative plus every declared critical state change, with crash-recoverable remaining obligations. Publication returns accepted core truth with an effects/publication status; the UI cannot begin another turn until required obligations reconcile and the same original outcome is installed/acknowledged. Queries during recovery label the committed core and blocked residual generation; never compose a silently inconsistent playable snapshot. A completed-but-unacknowledged acceptance installs the same committed revision and does not reapply effects.

The private movement seam's table/geometry effects remain conditional legacy operations; its current entity place/on-stage/core identity changes become SQL commands in the acceptance transaction. Preserve warm solver inputs, original generation-position conflict behavior, source binding, capability revocation and private publication suppression. Ordinary movement uses the same shared domain logic, with host core-command adapters replacing its old field sink. This does not grant extension callbacks transactional SQL access.

Optional current-profile results remain optional. Critical-field results enter validation as exact-revision-bound proposals; unswitched results retain existing guarded legacy handling. Incomplete optional preparation is recorded; recovery never makes a model call or catches up skipped inference. Fresh successful acceptance may schedule existing optional embedding work once with source commit/hash/currentness checks. Duplicate/historical/recovery paths do not repeat it. Model-disabled/vector-disabled play remains complete.

Existing accepted wording maintenance must preserve immutable original acceptance, add a superseding revision/head, invalidate affected FTS/exports and retain receipt lineage. Adopted raw history-edit/delete/clear/rollback endpoints reject. Do not emulate rewind by deleting SQL suffixes. If preserving an existing destructive UI action would require new tracked-impact semantics, return a clear unavailable-until-continuity-workflow response for adopted campaigns; Phase 7 owns rewind/retcon. This is a documented visible safety change, alongside migration/recovery status and rejected unsafe model field writes, rather than pretending exact UX parity for an unsafe operation.

## R. Existing-campaign migration

| Input state | Required behavior |
| --- | --- |
| No Phase 4 metadata, no adoption evidence | Establish explicit legacy incarnation/catalog classification; continue P3 play; conversion is an explicit campaign operation |
| P2 staging artifacts present | Inspect only as historical source evidence; retain; obtain a fresh final snapshot and new live candidate; never auto-promote |
| Valid completed P3 pair/outcomes | Validate independently, preserve/import all receipts/lineage/head and aliases |
| Draft exists, no unresolved acceptance | Offer legacy accept/discard; block cutover until resolved; import all retained revision history after resolution |
| Pending/recovery-required/unacknowledged acceptance | Drain/reconcile/ack P3 first; no cutover, automatic selection or guessed repair |
| Completed legacy wording edits/deletions | Validate maintenance chain explaining current versus original prose; import both retained evidence and current/tombstone representation |
| Missing/corrupt critical file, unsafe JSON, duplicate keys, ambiguous identity, conflicting mirrors | Produce cutover-blocking finding with locators/hashes; source intact; no waiver/first-match merge |
| Unexpected sidecar/authority declaration | Require independently bound support; current P3/P2 do not make it canonical; fail closed |
| Stale pre-adoption backup restored over adopted storage | Catalog/incarnation/portable/DB mismatch closes campaign; use explicit coherent restore or import-as-copy, never downgrade by filename |
| Reused storage key after delete | Require new incarnation and new canonical identity; reject old metadata/commands |
| Unknown/uninstalled custom table or asset | Preserve bytes; independently classify criticality; unknown criticality blocks rather than pretending optional |

Preview reports mapping decisions, exact adopted fields, conflicts, resulting owners, expected source hashes, recovery locations and rollback boundary. No real user campaign is automatically converted merely because Phase 4 code ships or an implementation session runs. 4B1 and automated 4B2 proof use disposable campaigns; a real campaign conversion is initiated by its explicit operator action and has the same required checks.

## S. New-campaign behavior

After the Phase 4 feature is enabled and all gates pass, a genuinely new campaign initializes the core directly in SQLite, without historical legacy import/shadow machinery. DB generates canonical campaign/child IDs, empty head and core schema/control set; a sealed initialization manifest binds the genesis state and empty-source proof. Internally execute valid P1 initialization/verification/prepared/cutover transitions as one initialization transaction, preserving the stage/epoch vocabulary, but do not expose a fake historical import to the user. Publish catalog/portable generation under a closed fence and verify the genesis recovery artifact before play.

The first successful persisted gameplay/lifecycle change latches the entire core. Core creation/import/bootstrap is distinguished from gameplay; any explicit user character/inventory initialization command after publication counts as a new-owner write. Core identity/control/HP/inventory initialization uses typed commands; `initializeCampaignState`, character-card import and PC creation cannot save those fields to legacy first. Later-phase context/module/lore/presentation state initializes through the legacy adapters, not new SQL truth tables. An old-format imported campaign follows R, not the new-empty shortcut.

## T. Startup/recovery

| Observed state | Startup decision |
| --- | --- |
| Independently known never-adopted legacy | Use legacy router adapters/P3 recovery as today; no live DB open |
| Shadow candidate | Continue legacy play if no freeze and source lifecycle healthy; report candidate backlog/divergence; candidate corruption does not change owner |
| Prepared/frozen | Reopen closed; inspect durable final snapshot/candidate/proofs; resume or explicit abort; no new generation |
| SQLite/retired with coherent catalog, portable identity, DB and proofs | Open/check DB, recover native WAL, reconcile closed legacy effect batches/install unacknowledged outcome; enable play only when ready |
| SQL cutover committed, outer publication incomplete | Follow recorded transition under `adopting` fence; complete/verify publication, or allowed prewrite rollback; never choose legacy from a missing response |
| Adopted DB missing/malformed/integrity failure | Recovery-only; preserve files/WAL; verified snapshot restoration or fix-forward; no automatic creation/reimport |
| Adopted catalog/portable/control metadata missing | Recovery-only; reconstruct only through explicit verified recovery proof, not fresh legacy initialization |
| Adoption/campaign/storage nonce/digest mismatch | Recovery-only with typed conflict; no guessed rebind |
| Stale v1 sidecar after adoption | Preserve as historical input if it exactly matches recorded source digest; reject its use as live routing/latch; unexplained drift reported as conflict |
| Frozen source file missing after retirement | No legacy authority fallback; distinguish optional forensic copy damage from missing required recovery/asset evidence as P specifies |
| Interrupted restore/delete/schema upgrade | Catalog lifecycle fence stays closed; inspect exact operation manifest and resume/quarantine; no generic create/fallback |
| Rolled-back but canonically adopted legacy campaign | Open retained control/outcome DB and legacy adapters at new epoch; missing DB is a recovery fault |

Never use `readJson(..., [])` or `null` fallback for required adopted core/control metadata. Distinguish valid absence from parse/I/O/missing-record faults. Initialization cannot overwrite unexplained temp/lock/candidate remnants. Reuse explicit exact-token lease recovery; PID/age absence alone never steals a stale lock. Windows directory fsync remains best effort, so document tested process-crash guarantees separately from hardware power-loss claims.

## U. Backup/restore

Backup is now a **campaign-generation operation**, not suffix enumeration or `copyFile` of an open DB. Extend `backup.js` with an adopted branch selected by the router/catalog, before its current managed-file detection; never fall through to legacy backup when the DB or metadata is missing. Existing never-adopted backups retain their format/behavior.

Under the campaign serializer: fence new writes, drain/check required legacy effects, pin head/control/schema/storage/domain versions, call native SQLite backup API (including committed WAL), capture the matching legacy remainders/unswitched files, adoption/portable metadata, original replay evidence, lore and required local assets. Hold the campaign generation stable for the entire mixed-store capture; SQL backup serialization alone does not freeze JSON/assets. Exclude optional vectors, vault/settings/provider credentials, request dumps and hidden reasoning. Include source manifest or content-addressed preserved source payloads needed for adoption/receipt proof; optionally include generated exports as nonauthoritative members.

Publish a versioned `phase4-campaign-backup-v1` directory/container only after all allowlisted members, lengths and hashes are sealed. The manifest binds canonical campaign/adoption digest, backup generation, source currentness nonce, head/commit sequence, core control stages/epochs/latches, schema/checksums, replay/legacy-effect state, residual versions and object inventory. Auto-backup deduplication uses these version/digest facts, not only current suffix-based MD5. In-progress output is `.partial` and not restorable/playable. A forensic backup may preserve an unresolved SQL effect batch, but is clearly recovery-only; normal playable restore requires it reconciled or safely replayable from sealed exact operations.

Use the P2 independent isolated-restore principles: restore outside DATA_DIR, project/Vite/public/asset/live roots with canonical junction-aware overlap checks; refuse traversal/symlink/overwrite; make original source/DB/artifact paths unavailable; reopen restored native DB and verify role/bindings/history/integrity/FKs, canonical head/state/identity/outcomes/control and asset closure. Keep external proof bound to artifact digest, schema, adoption digest and expected semantic head/state. The drill does not run model/native domain producers. P2 staging restore-proof alone does not certify a live backup.

For actual restore, first verify the artifact and snapshot-loss disclosure for replacing current state, then take a coherent pre-restore artifact. Persist the outer `restoring` fence before replacing anything. Stage an entire new generation (DB, residuals, manifest/assets/identity) and validate it before publication; close old DB handles. Publish one catalog generation pointer last via durable replacement. An interrupted pointer publication leaves either old-ready generation or explicit restoring state, never a mixed runnable generation. Retain the displaced generation for explicit recovery; do not delete it on an ambiguous failure.

Rotate storage nonce and application currentness generation on restore even when canonical fictional IDs/head move backward. Require `(canonical campaign, storage incarnation, currentness nonce, expected head/domain version)` for unseen writes; capture those values when an async request is scheduled, then recheck at commit/sink. Preserve historical first-write evidence and transition history even if restoring a pre-first-write snapshot; snapshot restoration is not a way to call ordinary rollback after the original latch fired. A pre-cutover restoration that intentionally returns to legacy is a disclosed whole-campaign restoration operation with a new generation and audit fence, not `rollback` or an automatic SQL-to-file merge.

Retain a typed `commit_high_water` in campaign storage/control history and backup manifests. On same-identity restore, reserve above the maximum of the restored and displaced generations' committed sequences before enabling writes; the next commit follows the restored active parent but gets a sequence greater than every known previous commit. Retain links to displaced history as historical evidence, not a playable branch. This prevents a restored head from reusing an old committed identity/order value. A portable continuation carries its high-water reservation; a copy has a new campaign scope. Storage nonce checks still protect stale row/selection versions independently.

Import target-backup outcomes unchanged and retain a local side of displaced accepted/intended command identities sufficient to deny their reapplication. Store that operational fence in the newly published generation's outcome repository with explicit historical/displaced status (I), not a new command namespace. Verify both caller-key and command-ID cases, old/rebound epochs, stale delayed results and fresh actions with newly allocated keys. Restoring must not re-enable already consumed/replayed actions merely because their original result is absent from the older fiction snapshot.

## V. Export/import/copy/rename/delete lifecycle

| Operation | Identity, authority and publication contract |
| --- | --- |
| Human-readable export | Generate lossless narrative/state views from SQL through router; include source commit/version and explicit unswitched fields; not a playable authority artifact |
| Portable playable export | New versioned adopted format includes live SQLite snapshot, canonical adoption map, full lifecycle/replay/control/head, legacy remainders, required external assets and manifest. Current v1/v2 legacy importers reject it before writes |
| Continuation import/transfer | Preserve canonical IDs and original outcomes, validate all provenance/adoption/latches, allocate new local storage nonce/root, reject a conflicting active local continuation. Imported source nonce never authorizes local new writes |
| Import-as-copy / duplicate | New canonical campaign and complete scoped child rebind; retain foreign original IDs/receipts as provenance and read-only historical lookup, never executable commands in the new campaign. New local command namespace/capabilities; no partial rewrite of references |
| Unresolved artifact | Allow forensic export; playable import/restore rejects unresolved/ambiguous legacy acceptance and unexplained SQL obligations before destination publication |
| Display rename | Update display metadata only; canonical identity/adoption/outcomes unchanged |
| Storage locator rename | Fence/close handles, atomically publish new catalog locator, preserve root/incarnation/canonical identity and aliases; invalidate local client nonce; no identity derivation from new name |
| Delete | Fence campaign, close handles, quarantine root, dedicated legacy/replay/control generation and owned files coherently; retain catalog tombstone. Leave shared assets until ref-count/closure says owned. Interrupted delete cannot reopen as new legacy |
| Recreate same filename/key | Allocate fresh storage incarnation and canonical campaign; old tombstone/control/commands never attach. Require explicit cleanup/restore choice if old artifacts conflict |

Lifecycle operations use the same serializer/fence and operation receipts as backup/restore, so retry after acknowledgement loss completes the original publication. Use manifest allowlists, filesystem-safe root keys and canonical path containment. Keep P3 URL/asset aliases to preserve prose bytes. Do not reuse generic campaign suffix deletion for adopted roots or serialize a SQLite DB into the existing v2 legacy file bundle without a distinct role/format.

## W. Crash/fault strategy

Use both statement-level fault injection and real child-process termination. Name durable boundaries in the implementation and drive a table of every prefix, rather than a few convenient throws. Assert source byte manifest, openable DB integrity/FKs, active owner/head/currentness and duplicate result after fresh-process reopen. Never clear WAL/locks to force a pass.

| Fault boundary | Expected surviving fact / proof |
| --- | --- |
| Legacy commit before shadow notification; shadow BEGIN/row/COMMIT/ack | Legacy result remains successful; candidate gap/divergence observable; rebuild/replay blocks readiness until verified |
| Final snapshot enumeration/copy/seal or verifier publication | Drift/partial output never eligible; original source unchanged; missing projection regenerates only from matching durable report |
| Freeze before renderer drain, delayed save/mod/manual/optional write | Server rejects stale sink write; no falsely acknowledged unsaved state; freeze abort/resume explicit |
| Prepared state persistence before/after final verification | Reopen frozen; changed manifest/head/asset/backlog invalidates readiness |
| SQL cutover before/after COMMIT, before/after portable/catalog publication | Entire core remains legacy or SQLite coherently; outer fence prevents playable split; no missing-response fallback |
| Recovery backup after DB copy/before manifest, drill after member copy/open/proof | Partial artifact/proof unusable; play gate remains closed; real source-unavailable restore required |
| First authoritative mutation before/after each core row, head, change set, dirty/FTS row, outcome and latch statement | Before COMMIT: none visible; after COMMIT: all visible with immutable original outcome and true core latch |
| COMMIT succeeds, HTTP response/ack lost; duplicate races | Same original outcome, one accepted revision/effect batch/commit; no new producer calls |
| Standalone inventory/draft/entity first write rather than acceptance | Entire core latch sets; rollback prohibited even before first new accepted Story |
| Required legacy effect between target publication and SQL step mark | Reconcile exact before/after version, record applied without repeating; changed target blocks, never recomputes |
| Export/index/projection update partial/failed | Core truth/outcome/latch unchanged; dirty watermark retries deterministic generation, no legacy authoritative write |
| Backup concurrent with mutation/optional result | One coherent serialized generation, committed WAL included, no cross-version asset/remainder mixture |
| Restore before/after fence, staging, nonce/fence insertion, pointer publish, response | Closed or complete generation; stale clients/commands cannot apply; original artifact/displaced generation recoverable |
| Retire before/after control commit | SQL still owner; no reopened legacy writer/read; latch never cleared |
| ENOSPC/fsync/rename/permission/busy/native I/O fault | No claimed success without durable decision; original evidence retained; typed retry/recovery status |

Concurrency fixtures must exercise two real renderer-equivalent clients, duplicate IDs/keys, independent conflicting keys, concurrent head/row updates, manual maintenance, background stale result, campaign switch, backup/cutover/restore overlap and two attempted servers against the same DATA_DIR. Recheck after asynchronous yields, not only at request entry. No requirement for multiplayer/distributed consensus is introduced.

## X. SQLite corruption/schema-upgrade behavior

Malformed DB, failed integrity/quick check, FK violations, bad/missing WAL, wrong marker/binding, unsupported schema, altered checksum/history, missing DB or contradictory control-set rows all deny adopted writes and produce distinct sanitized recovery codes. Preserve DB/WAL/source artifacts for inspection. No fallback/rebuild from stale legacy files, no automatic vector-driven recovery, no unsupported `VACUUM`/WAL deletion repair. Rebuildable FTS corruption may be repaired from canonical SQL evidence under a verified maintenance procedure only after authoritative table/control integrity is established.

For future supported schema upgrades: freeze/drain, create and actually verify a coherent recovery artifact, create an upgrade generation via SQLite backup, run the checksummed migration runner transactionally on that copy, independently validate data/control/outcomes/adoption invariants and schema, then publish through the lifecycle fence. Keep the old generation intact until publication and verification succeed. No background read/write against half-migrated schema; ordinary startup opens supported schema or recovery/upgrade-required state. A failed migration reopens the old complete generation if the fence proves it current, or stays recovery-only if publication is uncertain. Never silently migrate the sole recovery DB in place. Migration must preserve latch/replay keys/identity and advance format epochs when command compatibility changes; storage generation and schema version are distinct from content versions.

## Y. Writer/read-path static gates

Update `writer-inventory.json` as an actual field-aware migration scoreboard and regenerate its Markdown. For each migrated producer record old boundary, exact adopted fields, command adapter, new owner, retired legacy sink, residual nonmigrated fields, and proof. Do not flip every writer to target-owner or blanket-grandfather its old sink. Sink ownership is not semantic producer authorization; inventory stays development metadata.

| Competition / boundary | Phase 4 disposition |
| --- | --- |
| `archive-editors`, `turn.pending-lifecycle`, P3 lifecycle/acceptance sinks | SQL Acceptance/Draft/Maintenance services for adopted campaigns; file-only append/history save rejected |
| `inventory-writers`, profile scan/UI | Typed item/resource commands or nonauthoritative proposals; legacy inventory/profile critical mirror writes removed |
| `presence-writers` including header/travel/worldmap | Core presence commands now; legacy route/progress/geometry remains, no second current-place writer |
| `health-overlap` including enemy spawn/update/damage/hydrate | Host entity/health split now; enemy-only data stays scheduled 5C |
| `npc-writers`, PC create/import/rename/delete | Identity/control/condition routed now; processes/presentation remain 5A; no name-based canonical merge |
| `chapter-editors` and extracted entities | Editorial legacy writes retained; source-bound derived index/scene-count adapters cannot rewrite frozen evidence or core identity |
| `derived-assertions`, relationship writers | Existing noncore semantics retained; no new authority from extracted prose; source refs mapped, later phase labels retained |
| Whole-state/CRUD/hydration/transfer/backup/delete/generic tables | Domain/field splitting and adopted lifecycle branch; no unguarded suffix/path fallback |

Extend the migration gate deliberately: today `check-migration.mjs` classifies **all `server/db/` as staging** and forbids gameplay importing it. Split recognition into staging-only and live DB capabilities, allow only the dedicated live opener to import native SQL, and keep P2 no-gameplay/no-provider boundaries intact. Add compiler/source-specific negatives, not a broad removal of the gate. New live repositories may not import provider/vector/mod execution, vault or frontend store code.

Add static tests for direct file reads/writes of adopted domains, imports of live DB handles outside private repositories, raw SQL outside schema/repository allowlists, imported code reaching retired target sinks, legacy fallback on ENOENT/control loss, and source-less compatibility views. Exercise runtime negatives as the authoritative complement: call mounted old endpoints and sinks after cutover/retire; attempt raw `state/npcs/locations/mod-table` replacements, `archive/next-scene` legacy fallbacks, forged host metadata, direct draft-marker insertion and stale UI caches. Derived/export/recall readers have narrow documented projection capabilities, not legacy authority exemptions.

Retain P3 worldmap source fingerprints/capability containment and extension freeze; change only exact source sites needed by these host adapters and document them. Do not broad-refreeze the extension inventory. Rebuild the dependency graph after import/config changes **if** the instructed script exists; current source/P3 report says `scripts/patch-graph-imports.mjs` is absent. Record absence without inventing tooling or claiming a rebuild.

## Z. Phase 2 staging relationship

Keep the P2 CLI, staging marker/schema/bindings/outcome ledger, sealed capture format, report scopes and independent restore tests. Operators must see `STAGING — NONAUTHORITATIVE` versus `LIVE CAMPAIGN — CORE AUTHORITY` on every relevant status/report/inspection. No staging opener mode, `assertImportEligible` result or `new-disposable-import-copy` identity authorizes live routing/cutover.

Typed Phase 4 import consumes preserved snapshot bytes and uses a new adoption/mapping/report layer; existing staging rows are inspectable evidence, not typed current truth. Reuse pure byte-range/privacy/path/manifest helpers by extracting narrow shared utilities where necessary; do not make offline migration execute hydration/mod/provider code. P2 snapshots made before legacy changes remain historical. After adoption, old P2 tooling either inspects those historical artifacts or explicitly rejects live campaigns with a message directing operators to live backup/inspection; it must not create a seemingly current file-only backup of an adopted campaign.

Do not retroactively reinterpret old P2 reports as canonical-adoption certificates. P2 post-adoption support is limited to artifact inspection/recovery evidence; creating a new live-authority artifact uses Phase 4 services. Preserve raw unresolved P3 evidence in offline artifacts even when playable conversion is blocked.

## AA. Phase 3 operational-file relationship

For unconverted campaigns, `.drafts.json`/`.acceptance.json` and P3 services remain live and unchanged in semantics. For converted campaigns, import and freeze them with hashes: all immutable revisions/attempts/transitions, source/assistant bindings, generation position, journal outcomes/head/high-water, prepared/completed maintenance, publication/ack dispositions and asset aliases. Do not retain a writable shadow P3 acceptance journal alongside SQL.

New lifecycle/acceptance/recovery endpoints dispatch through the router and expose a versioned SQL publication token carrying canonical identity, storage generation, head/selection/content versions. Preserve old response fields as compatibility projections where required by real hooks, but make their source explicit. Never synthesize a legacy `.acceptance.json` for guards to consult. Update `managedStateSave`, `acceptanceWriteGuard`, API transport and campaign switches together; an adopted guard reads SQL/currentness or denies, never defaults to unmanaged because the old file is missing.

Historical aliases resolve original outcomes through the one repository, including after permitted rollback. Remainder effect reconciliation can reuse pure P3 field-patch/version logic, with typed allowlisted targets and no critical-field overlap. New backups need not include operational JSON copies because SQL now carries that role, but must include frozen source evidence needed to validate imported history. Do not delete replay evidence to shrink journals.

## AB. Eval/test strategy

Preserve all old baselines and reviewed dispositions. Phase 0 v0 stays VALID with its five MATCH/BYTE_STABLE results and the same two known visibility findings. Phase 1L constrained seven-scenario candidates remain separate/unpinned unless separately authorized. P2 staging evaluation and `phase-3-acceptance-v1` continue against their intended legacy adapters; add adopted variants rather than weaken their old assertions or repin storage changes away.

Add a separate **`phase-4-authority-v1`** deterministic suite and launcher, plus native integration/process fixtures. Its output contains IDs/aliases, counts, hashes, versions, owner transitions, transaction/replay/proof results and sanitized timing references; private prose/provider traces remain ignored. Proposed commands are `npm run test:phase4`, `npm run eval:phase4`, and a Phase 4 live-smoke mode of the existing runner; these commands do not exist yet and must be added/tested by implementation.

Coverage includes every R/AC/X matrix row, W boundary and T startup state. Required campaign families: empty/no-PC, post-P3 small, 250-scene parity fixture, multi-thousand-turn bounded-read fixture, many revisions/retained aborted Continue, historical maintenance, populated NPC/location/inventory, all actual bundled Arc/enemy/worldmap descriptors, explicit same-name distinct entities, corrupt/ambiguous/mirror-conflicting sources, unknown custom tables/assets, two-tab writes and stale restored generations. Test new-empty and never-converted legacy paths as well as converted paths.

Run baseline legacy acceptance then equivalent adopted acceptance from identical frozen responses/inputs and compare **same Story wire prompt/provider calls, selected revision, accepted prose/hash and deterministic gameplay effects**. Normalize only explicit identity/storage-observation differences in the new Phase 4 result; keep v0 untouched. Expected visible differences are migration/recovery status, source citations, explicit unsafe-write rejection and adopted destructive-history deferral from Q. Any other difference requires a corrected-invariant report and test, not silent parity exceptions.

Before live enablement run meaningful existing suites: full application `npm run test:run`, engine `npm run test --prefix packages/engine`, engine contract typecheck, frontend build, base-app gate, architecture/inference/migration gates, P0/P1L determinism, P2 evaluation and P3 evaluator. Use actual script entry points/arguments from checkout; `scripts/phase3/evaluate-acceptance.mjs` currently has no package alias. Add the Phase 4 tests/static negatives and repeat its sanitized deterministic output independently. Compare changed-file lint with HEAD by rule/file; do not expand into unrelated lint repair. Run i18n for new operator/error UI. Do not rerun the full matrix after every small edit; use affected tests, then one final full run after changes stabilize.

The roadmap's 4B2 live requirement is real: run the existing **seven fixed inputs** on the named local reference environment against a disposable converted campaign with **actual SQLite acceptance/reopen**, not the old synthetic-only campaign API. Collect model/quant/server/version/hardware/offload/context/output settings, queue wait, visible TTFT, provider attempts, accepted visible-output success, end-to-end/commit timing, no-vector/background-disabled behavior and human observations. Do not change provider settings or add required calls to make it pass. Keep private prose/config outside Git. If the endpoint/environment is unavailable, report that exact unfulfilled criterion and leave live-readiness/Phase 4 completion pending; do not invent results or claim deterministic tests replace this smoke.

## AC. Performance/operational evidence

Capture comparable pre-change legacy measurements using the P3 harness/fixtures and the same machine; its report records JSON journal write amplification (roughly 0.84–1.29 MB after twelve synthetic commands) and acceptance p95 of 158/174/354/249 ms for its four measured fixtures. These are historical observations with excluded provider/private-domain preparation time, not target limits or a promised speedup.

Measure SQL transaction duration, full acceptance including required residual reconciliation, bounded read/query count, campaign open/startup, draft browsing, shadow/import/final verification time, WAL size/checkpoint behavior, DB bytes written, export/projection work, coherent backup size/time and source-unavailable restore time. Use empty/10/250-scene fixtures plus realistic large histories and populated modules; report samples/p50/p95/environment, preparation versus commit versus publication, cold/warm state and exact source/tool identity. Do not put variable wall-clock samples in byte-stable artifacts.

Assert bounded/index-supported normal access and no whole-outcome/history rewrite; report `EXPLAIN QUERY PLAN`/row/page counts. Record WAL growth under long reads/backup and after checkpoint, with finite busy handling; avoid checkpoint per token/turn if it creates avoidable latency. Record SQL-plus-residual write amplification rather than claiming all JSON costs disappear. No invented universal latency threshold; investigate regressions and document tradeoffs against the same workload.

Deliver `docs/phase-4-authority-operations.md`, `docs/eval/phase-4-status.md`, sanitized evidence under `docs/eval/phase-4/` and ignored detailed run logs. Operations must explain preview/blocked findings, staging versus live identity, freeze/cutover/first-write states, duplicate lookup, rollback versus snapshot restoration, storage currentness, native DB/WAL preservation, leases, recovery-only errors, backup/drill/import/delete and supported fix-forward paths. Real campaign conversion remains explicit operator work.

## AD. Privacy/security

Campaign DB contains expected fictional/private user content, not provider credentials, vault material, hidden reasoning, raw prompts/request dumps or diagnostics containing those values. Existing revisions/messages can contain reasoning/debug fields; import a reviewed allowlist of visible text and lifecycle facts, keep forbidden diagnostic fields out of SQL/portable campaign manifests, and never copy raw application settings/vault into snapshot closure. The original P2 structured contamination blocker remains; ordinary fictional prose about a secret is not credential contamination.

Reports/errors use codes, IDs, paths relative to a declared root, hashes and counts; avoid native SQL errors echoing text values. Backup/transfer artifacts are private data, hashed for integrity but not claimed encrypted by default. Reference existing allowed asset roots with traversal/symlink/junction containment; no remote fetching during import/restore. Deny serving DB/WAL/backups/adoption ledgers through static/Vite asset routes. Use parameterized queries and validate untrusted request payloads. No new provider/network access is required by authority migration.

## AE. Extension boundary

Retain the exact private host-owned bundled worldmap preparation exception approved in the P3 plan/status. Its capability stays bound to one validated acceptance/campaign/revision/hash/frozen input set, revoked on completion/fault/switch/disable, unavailable through public manifests/event payloads/caller metadata, and recovery uses recorded operations only. Verify the actual shared bundled source/fingerprints after host adapter edits.

Core writes requested by mods pass a host-owned facade/command adapter with real operation authorization; arbitrary `ctx.write.updateContext` or `ctx.table.write` cannot overwrite core fields. No SQLite handle, generic effect interception/native injection service, new manifest transaction permission or arbitrary extension access to the outcome/latch repository. Existing first-party module calculations/UI remain working through joined projections and legacy remainders. General executable-extension closure/redesign stays Phase 10; arbitrary native JS/external disk writers remain outside the current cooperative-process guarantee and are not newly certified.

## AF. Later-phase deferrals

- **4C:** persistent narrator profiles/directions, scope/consumption/expiration/removal, factual-OOC pending flow and indexed active directions. Keep current Ask-GM/confirmed next-turn brief/history trust; do not migrate old messages into active direction.
- **5A:** full NPC/process/goal/pressure/relationship/faction/quest/clock schemas. Only shared identity/presence/health fields are removed from their old authority now.
- **5B/5C/5D:** typed Arc, enemy encounter/compendium/tactics, map/topology/travel/discovery/location descriptions; keep shared core adapters now as required by 4A2.
- **5E:** completion of frontend authority/cache migration for remaining domains; Phase 4's own writable mirrors must already be retired.
- **6:** epistemic claims/`knownBy` interpretation, witness-to-belief conversion, relationship-memory semantics. Preserve evidence without new factual authority.
- **7:** continuity correction/retcon, rewind/dependency review, four-category synchronization and detected sync issues. Bounded existing wording maintenance and typed current-value commands are not a new correction engine.
- **8/9:** unified retrieval/lore cutover, provider/context packing/output budgets/capability tuning; reuse current prompt/call behavior.
- **10/11:** executable-extension closure and final all-domain legacy deletion/scale/release recovery hardening. Phase 4 still delivers its own live backup safety, bounded reads, WAL recovery and source retirement.

## AG. Implementation packages

Implement in **one session across three broad packages**. Internal gates preserve roadmap milestones; no conversational approval between routine packages. Tests/fixes within the package are ordinary implementation validation, not an independent-review loop. No real user campaign conversion is part of automated validation.

### Package A — adoption, live foundation, typed import (4A1 and 4A2)

**Files/systems:** new `server/db/liveCampaignDb.js`, `server/db/live-migrations/001-core.js`, `server/repositories/live/`; canonical/critical command contracts under `packages/engine/src/contracts`; host adoption/import/verifier services; portable/catalog binding and generation utilities; shared pure P2 byte/manifest helpers as justified. Update capability recognition in migration/writer gates narrowly. No live gameplay enablement.

**Implementation:** separate native role/schema/connection lifecycle; F schema; DB IDs and immutable adoption map; exact field manifest/splits from C; typed importer and independent verifier for all four critical domains plus accepted/draft/outcome history. Source provenance, corrected-invariant findings, source hashing and legacy-remainder extraction. Catalog/portable fence primitives that refuse reused locators/lost metadata. Use current P3 validators to reject incomplete/ambiguous acceptance; do not repair it during import.

**Tests:** migration transactions/checksums/SQL constraints, ID scope/collisions, explicit versus inferred identity/health/holder/location, typed source omissions caught independently, P3 maintained/original receipt mapping, module shared-field extraction versus retained remainder, staging/live marker rejection, source-byte preservation and privacy/static negatives. Capture comparable pre-change acceptance/fixture evidence now.

**Automatic continuation gate:** all R01–R06 repository/import tests pass; independent typed comparison and FK/integrity pass on supported representative fixtures; known ambiguous fixtures are blocked with source intact; staging/legacy tests still pass; no gameplay route can select candidate authority. Proceed directly to B.

### Package B — routed acceptance, atomic transition and rehearsal (4A3 and 4B1)

**Files/systems:** concrete router/MutationService/AcceptanceService/control/outcome capabilities; `acceptanceCoordinator`, draft service/adapters, managed-state/acceptance guards, archive repository/service/routes, campaign/table routes; `pendingCommit`, acceptance runtime/preparation, store/transport/hydration and UI command adapters; bundled enemy/worldmap host boundaries; cutover/shadow/quiescence services and initial live backup/restore implementation.

**Implementation:** full G–Q routing and legacy coexistence; indexed reads/caches/projections; capture/shadow/compare and source-current verification; transactional data/outcome/all-core latch and historical P3 aliases; SQL-owned effect obligations/conditional legacy remainders; core-set control transitions, no-postwrite rollback, epoch advancement and adopted-legacy rollback replay adapter. Implement **coherent backup/isolated restore/export at least far enough for full 4B1**, not a stub deferred until after cutover. Keep activation limited to detached/disposable roots until C closes.

**Tests:** real legacy versus SQL acceptance parity and no-vector/no-model canonical turns; caller-key/command-ID replay across transition/rollback/restore and stale results; all write-boundary/native process kills; host authorization/player agency; mounted retired route/read negatives; two-tab/delayed sink races; full rehearsal quiesce/final capture/import/verify/backup/source-unavailable restore/simulated first acceptance/projections/export/restart. Source manifest must remain unchanged.

**Automatic continuation gate:** R07–R12 pass, including **actual** 4B1 restored artifact and first-write all/none/latch proof; no unauthorized bypass/partial core stage; expected prompt/prose/effects/calls match or corrected-invariant differences are explicitly tested; legacy and P3 recovery still pass. Proceed directly to C with no real campaigns enabled yet.

### Package C — per-campaign 4B2, lifecycle/recovery and closure

**Files/systems:** final catalog/startup/play gates; campaign create/import/rename/delete, backup/restore/transfer services/routes, assets/root guards and UI operator status; static scoreboard/read gates; new `scripts/phase4/` evaluator/measurements and test suites; package scripts, i18n and operation/status/evidence docs.

**Implementation:** production per-campaign conversion command/preview/status with frozen final source and both recovery proofs; new-empty direct-SQL behavior; complete U/V/X failure/resume/currentness/replay fences; retain original files/exports distinction; static retirement with residual routes; finish corrupted/missing metadata/DB startup handling. Run 4B2 end to end on disposable representative campaigns and the fixed live smoke with actual DB acceptance. Do not automatically convert real user campaigns or implement 4C.

**Tests:** every matrix/startup/lifecycle/fault case, adopted/legacy round trips, whole-generation restore/source removal, copy identity rebinding, storage reuse/tombstones, WAL backup, corruption/checksum/newer schema and upgrade-copy faults, legacy read/write rejection, large-history bounded access. Run AB's final regression set plus repeated Phase 4 evaluator, AC measurements and required live smoke.

**Completion gate:** all AJ criteria evidenced; any missing external live-smoke evidence is reported as an unfulfilled completion criterion, not a waived PASS. Produce changed-file inventory, exact commands/results, acceptance-row evidence links, measured performance/limits, corrected-invariant/visible-change list, remaining risks and deferred work. **Stop and report.** User launches the independent Sol High review separately.

## AH. Stop conditions

Stop dependent implementation and report the exact source/roadmap conflict only if:

1. Canonical identity/critical ownership cannot be established without guessing, and the problem requires a new mapping policy rather than an expected blocked-campaign finding.
2. Source demonstrates a target-domain requirement inconsistent with the roadmap or the approved C field manifest.
3. Data/outcome/core latch cannot share one durable decision under this topology, or required rollback would lose replay identity/latch evidence.
4. Restore cannot publish one coherent generation/currentness fence, or P3 acceptance correctness requires out-of-scope domain/extension redesign.
5. Preserving a required first-party behavior forces Phase 5+ semantic migration, a public generic transaction capability or new required model calls.

Ordinary failing tests, stale fixtures, implementation bugs, missing graph script, expected corrupt/ambiguous campaigns and narrow host adapter changes are not architectural stop conditions. Fix ordinary failures within scope. Missing live endpoint blocks only the dependent measurement/acceptance claim; finish independent implementation/checks and report the specific remaining criterion.

## AI. Risks

| Risk | Containment / evidence required |
| --- | --- |
| Core fields hide in mixed records and generic table callbacks | Explicit field manifest, host extraction/join adapters, residual writes, mounted sink negatives and real bundled parity |
| Source snapshot cannot prove PC/entity/holder equivalence | Immutable adoption evidence; explicit uncertainty/blockers; no names/IDs-as-proof |
| Sidecar/catalog/DB disagree after crash | SQL owns control/latch/outcomes; outer fence closes publication; duplicate/epoch/startup fault matrix |
| SQL acceptance succeeds before legacy module effects finish | Durable batch in same core transaction; recorded before/after reconciliation; no next turn until required completion |
| Restored old state replays a previously accepted command | New storage currentness, preserved historical/displaced outcome fences, exact legacy codecs and stale-client tests |
| Whole-history projection erases SQLite performance benefit | Indexed/keyset APIs from first cutover; bounded normal caches; explicit bulk export/rebuild; query-plan/bytes measurements |
| Retired source or generated projection accidentally read as truth | Router-only core queries, source labels, static read gates and no-ENOENT-fallback runtime tests |
| Existing unsafe history operations conflict with typed state | Preserve wording revisions/receipts; reject destructive raw operations; defer impact-aware rewind to 7 explicitly |
| Filesystem/native process guarantees overstated | Native crash tests, full-sync/backup/manifest checks; distinguish cooperating processes from external edits/power loss |
| Completion costs grow into repeated agent review cycles | Three broad packages with automatic evidence gates; implementation validates once and stops; user-controlled independent review |

## AJ. Concrete acceptance criteria

These are completion requirements, not assertions that the planning pass ran tests.

1. Matrix R01–R16, AC01–AC10 and X01–X03 each have a linked implementation/test/evidence disposition; no core roadmap milestone is omitted or separately cut over.
2. New live role/schema/DB is unmistakably separate from staging and vectors; native DB constraints enforce identity/scope/FKs/head/version/control invariants and bounded indexed reads.
3. A verified immutable canonical campaign/record adoption map binds all critical imported records and P3 receipts; ambiguous/conflicting campaigns fail closed without rewriting source.
4. Exact accepted revision/hash/action/order, all required critical changes, successful provenance/change-set/dirty/FTS-source updates, original outcome and entire core first-write latch commit atomically. Every injected SQL failure yields all-or-none visibility after reopen.
5. Completed P3 and new canonical commands recover original outcomes under exact retries across cutover/epochs/retirement/rollback/restore without inference/recomputation or duplicate effects; reused changed semantics reject.
6. Shadow divergence is visible and blocks cutover; final freeze drains/revokes every cooperating write class, rejects unresolved P3 acceptance and independently verifies the fresh complete source/current head/state/assets.
7. 4B1 actually completes source-unavailable restore and simulated first SQL acceptance on representative disposable campaigns. 4B2 switches the entire core set once and gates first play on verified pre-cutover and cutover-generation recovery artifacts.
8. Old switched source bytes remain unchanged after accepted play/manual core edits/restart/export; runtime rejects old authoritative append/whole-save/table/read fallbacks. Legacy remainders remain separately owned and valid.
9. True rollback works only pre-new-owner-write at a higher epoch; standalone draft/core writes also latch; postwrite/retired rollback rejects. Snapshot restoration creates coherent new currentness and cannot silently merge SQL into files.
10. Startup implements all T cases, preserves WAL and never initializes/falls back over missing/corrupt adopted evidence. Restore/schema upgrade/delete interruption leaves a closed or coherent generation.
11. Live backup/portable transfer/copy/rename/delete/recreate preserve identity semantics, outcomes/control/assets and currentness; copies rebind scope, continuations reject identity conflicts, stale commands cannot apply after restore/storage reuse.
12. P3 private worldmap preparation and recorded recovery remain contained; enemy/map calculations target core owners while later module state stays legacy. No public transaction capability or new required inference is introduced.
13. Legacy/unconverted, new-empty and converted campaigns are playable with vectors/background inference disabled; same frozen Story prompt/calls/selected prose/deterministic effects pass, with only documented corrected-invariant/safety UX differences.
14. Old baseline/disposition/P2/P3 suites remain meaningful and pass; Phase 4 suite is independently repeated/byte-stable; build/engine/contracts/static/inference/i18n and changed-file lint comparison close with explicit results.
15. Required seven-turn 4B2 live smoke against actual SQL persistence is recorded with environment/call/latency/privacy evidence; no unrun external criterion is called complete.
16. Performance/boundedness/WAL/write-amplification/backup/restore/import evidence and operator docs are delivered; no universal threshold/speedup/power-loss certification is invented.
17. Implementation report stops before independent review/merge/tag and clearly leaves 4C and later phases deferred.

## AK. Implementation-agent workflow restriction

**Do not spawn subagents. Do not spawn an independent reviewer. Do not orchestrate a review agent. Do not autonomously launch a remediation-review loop. Do not perform or label your own validation as the final independent review.** This restriction applies to the entire implementation session, including package handoffs and ordinary test remediation.

Implement all approved Packages A–C, validate internally, fix ordinary affected-scope failures, produce the concrete completion report, and stop. Continue automatically between ordinary evidence gates; do not ask for conversational permission between packages. Stop only for AH architecture conflicts or report missing external acceptance evidence accurately. The user will manually launch **one fresh Sol High independent review**. Narrow remediation and affected-scope recheck follow only if that separate review requires them; merging/tagging are subsequent user-directed steps.

Target workflow: one planning pass → user reviews this plan → one implementation session across A–C → implementation stops/reports → user starts one independent Sol High review → narrow remediation/affected recheck if needed → merge/tag. No granular Phase 1 slice/reviewer workflow.

## AL. Recommendation

**Phase 4 is ready for implementation after the user approves this plan.** The roadmap identifies the exact core domains and coherent cutover; current P1/P2/P3 seams support the proposed work without requiring later typed domain migrations. The needed decisions are concrete here: separate live DB, independently evidenced canonical adoption, SQL-owned control/outcome/latch, field-aware legacy remainders, no post-cutover legacy fallback, and coherent generation publication/restore with replay fences.

This recommendation is readiness to build and validate, not permission to convert real campaigns or a claim that cutover proofs/live smoke have passed. All 4A1–4B2 gates remain mandatory. Phase 4C is the separately planned next phase. This pass changes only this plan document and stops before implementation.

# Phase 4C targeted independent-review remediation

Independent Sol High review required fixes before merge: blocking C1 (rename expired active narrator directions), and nonblocking C2 (stale consumed-direction projection). This records implementation and internal validation, not an independent re-review.

## C1: rename versus snapshot restore

Root cause: the mounted storage rename protocol validates a backup of the current generation, but then called the ordinary restore merge, which always applied narrator restore-boundary expiration and advanced narrator scope metadata. The successful HTTP response therefore hid a narrator lifecycle policy error. The previous evaluator lacked a mandatory active-direction rename fixture.

Fix: the existing private lifecycle passes its validated operation record into the merge. Only a storage-rename record with matching format, timestamp, parent backup, planned generation/nonce, prior campaign/generation and exact current semantic snapshot skips narrator restore transforms. There is no caller-controlled HTTP expiration flag. The restore endpoints reject injected operation/new-locator fields. Canonical core currentness still rotates through the existing protocol; narrator rows, profile, scope IDs/tokens, hashes, versions, provenance, outcomes and first-write latch are retained unchanged.

Genuine snapshot restore continues expiring active temporary directions, retaining displaced receipts and latch evidence. Copy and continuation retain inactive-temporary/profile-review behavior. No core authority membership or native guard was loosened.

Mounted regression coverage includes exact accepted Story/head/core-row preservation, all three active scope types, original historical narrator replay, stale pre-rename storage rejection, duplicate rename, fresh-process reopen, and actual process termination/resume at restore-sql-committed and rename-locator-published. Both process boundaries retain active directions after a further fresh-process read.

## C2: consumed-direction display

Narrator Controls subscribes to the existing Zustand draft notification and requests one refresh when a new usable durable binding arrives. Failed or aborted inference still displays committed consumption. Same-binding retry/swipe notifications do not cause another refresh or consumption. A new draft updates the display. No polling loop or state-manager redesign was added.

Projection publication checks request order, campaign-switch lifetime, canonical campaign/incarnation/generation/nonce and current metadata version. An audit response must still belong to the same projection object. Tests cover out-of-order responses, away-and-back campaign selection, rotation, older-generation lifecycle versions, stale pages and disabled legacy availability.

## Evaluation integrity and validation

The evaluator now requires each named mounted lifecycle/process regression and C2 regression. Missing or failed evidence, stale validation, missing repeat or missing acceptance rows derives phase4Completion INCOMPLETE. Negative gate tests cover these cases; a real stale-source refresh rejection also invalidated the former COMPLETE record. Current evidence derives COMPLETE only after all current checks pass.

Repeated deterministic evaluator: 88 passing tests, byte-stable normative SHA-256 6cabaf3caf4f35c76af8a1505c34832953086435e6caa6ecadf9d4b03556afb3. Source digest: b3ec6a10867ba3dc1f9afa56084efe3c1210622b8d99e5699dcb33083f8c61f2.

remediation-phase4c.json: 73 passed; remediation-phase4.json: 39 passed; remediation-process.json: 8 passed, 31 deliberately outside selected test filter; remediation-architecture.json: 157 passed; remediation-ui.json: 13 passed; remediation-gate-focused.json: 14 passed; remediation-completion.json: 3 passed.

Engine narrator contracts, migration/writer/inference/architecture gates, frontend typecheck/build, changed-file lint, writer report determinism and git diff check pass. No complete application-suite rerun was needed for these lifecycle/UI seams. The graph script remains absent; its attempted command is recorded. See [current validation](validation.json) and [acceptance matrix](acceptance-matrix.json).

The [pre-remediation evidence](pre-remediation/README.md) is preserved, including its known C1 coverage gap. Earlier baseline corpus bytes are unchanged. The [reviewed live smoke](live-smoke.json) retains its original source digest and exact artifact hash; no live inference, prompt or sampling change was made. New native/deterministic evidence covers this remediation, rather than re-labelling the historical run as current. Human quality remains MIXED and its open narrative findings remain attached.

## Disposition

C1 and C2 are implemented and validated. On December 16, 2026, the user reported that the independent Sol High review and affected-scope re-review accepted Phase 4C and explicitly authorized the completion commit, non-fast-forward merge into main and annotated completion tag. The implementer has not performed that independent review. Human narrative quality remains MIXED; acceptance is under the approved technical criteria, not proof of long-form narrative quality. Phase 5 work and real campaign conversion are outside this closure task.

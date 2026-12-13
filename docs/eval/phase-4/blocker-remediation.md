# Phase 4 C1?C3 remediation ? December 9?10, 2026

The independent final review identified C1?C3, and a subsequent read-only reproduction confirmed all three in the checkout. Earlier December 8 retirement/privacy/boundedness and completion claims did not cover these failures and are superseded by this remediation and its current validation evidence. No baseline was repinned.

## C1: retire destructive SQL-owned history

The authority service rejects adopted archive removal with HTTP 409 / `canonical-history-deletion-retired` before token handling, replay, command allocation or write publication. The host archive repository also rejects removal. The canonical narrative sink rejects removal when the narrative owner is SQL; legacy shadow capture retains supported legacy behavior. Single scene, suffix and clear routes use this boundary. No rewind semantics were added.

Mounted tests compare every database table, canonical head/version, state token and visible Story before/after all three rejected operations. They cover the canonical sink guard, native historical outcome replay and wording replacement. The populated authority-router test independently compares tracked player/health/inventory and all other tables. Unconverted requests still fall through to the existing legacy route. Full campaign deletion remains a separate generation lifecycle operation, covered by delete/recreate tests and the evaluator.

## C2: protect configured private roots

Vite's actual resolved configuration denies both default `data/` and the configured `DATA_DIR`, using the same process-environment/relative-path semantics as `fileStore`. It includes lexical and filesystem-resolved paths, including a not-yet-created descendant of a configured alias, and escapes glob characters in directory names. Configuration does not initialize private persistence or prohibit an external private root.

Vite's public-directory middleware bypasses `server.fs` checks. A middleware registered before Vite's static serving therefore resolves request paths and filesystem aliases and denies private-root descendants before either static middleware. Tests use Vite's real `isFileServingAllowed` plus the actual configured middleware mounted on Express. They cover DB/WAL/SHM, catalog/control, backup/recovery/staging, source/remainders/evidence, custom workspace roots, private roots under `public/`, external roots, glob characters, `/@fs/`, normalized dot segments, case and configured filesystem aliases. Ordinary application/public assets remain allowed. A final boundary regression also verifies fail-closed public serving when the configured private root is a filesystem root; the separator comparison handles this case explicitly.

## C3: lightweight archive index, bounded receipt expansion

Normal mounted `/state` and `/archive/index` reads are exercised together against an adopted native fixture. Ten imported turns are followed by native SQL command transactions/outcomes, ending at 3,000 turns with 2,990 native receipts. No inference is involved. The oldest native outcome is explicitly retrieved through `OutcomeRepository.find` and compared exactly with its original result; public coordinator replay across reopen/restore/copy remains separately covered.

The archive index retains O(history) lightweight rows for the existing UI. Indexed SQL joins retrieve command identifiers without selecting receipt result/semantic payloads. Revision aliases are batched. Only the bounded recent message projection decodes outcomes. The production message window contains at most 200 messages and therefore at most 200 unique accepted turns (100 in this paired fixture). Each unique turn performs one origin lookup and at most two indexed outcome lookups; index-only hydration performs zero receipt-origin or outcome-payload lookups. Historical replay remains authoritative and available on demand.

| Mounted fixture | Before outcome lookups | After outcome lookups | Before prepared queries | After prepared queries |
| --- | ---: | ---: | ---: | ---: |
| 20 turns / 10 native receipts | 20 | 10 | 182 | 155 |
| 3,000 turns / 2,990 native receipts | 3,090 | 100 | 6,392 | 405 |

At 3,000 turns the index returns 3,000 rows and state returns the correct 200 recent messages. Receipt-origin lookups fall from 3,100 to 100. The index alone uses 40 prepared queries at both sizes, with zero origin/outcome-payload lookups. Counts include mounted routing/authority reads. They are fixture measurements, not universal latency or query-count guarantees for arbitrary actor/draft data. Raw before/after evidence is in [blocker-remediation.json](blocker-remediation.json).

## Completion and retained live evidence

C1/C2/C3 are explicit mandatory acceptance rows. Completion requires their focused test suites and concrete runtime evidence, including the mounted large fixture's measured bounds; a missing/failed blocker cannot produce COMPLETE. The evaluator runs the remediation and actual Vite checks itself on every run. It still requires the existing current-source validation and lifecycle scenarios.

The accepted live-smoke record remains byte-for-byte unchanged with its original source digest. Its exact content hash is retained explicitly; it is not relabeled as a new model run. The human disposition remains PASS WITH DOCUMENTED LIMITATIONS. Hardware wording remains Radeon RX 9070 XT, 16 GB-class VRAM; 31 GPU layers remains not independently reconfirmed. No Ollama/live run was performed.

Integrated validation and the final evaluator hash are recorded in [phase-4-status.md](../phase-4-status.md). No merge, tag, Phase 4C, Phase 5 or reviewer/subagent work is included. The user will initiate the independent narrow recheck.

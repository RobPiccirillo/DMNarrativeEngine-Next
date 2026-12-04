# Required residual publication fencing

Package B remains incomplete. This checkpoint closes a specific sink defect: generation-local residual files are outside the original legacy-directory guard, and resolver recovery previously could publish a pending effect during a campaign freeze.

Every production required-effect reconciliation now enters through the central authority router. The publisher requires an explicit currentness capability. Its checks bind the campaign freeze, published catalog/portable generation and nonce, physical DB identity, SQL storage binding and SQL stage/epoch/control generation. These are locator/currentness checks; SQL control rows still select ownership.

The capability is rechecked at admission, before physical publication, inside durable temporary-file publication and before the effect receipt. Target versions are checked again immediately before rename and after publication. A moved target is retained and its recorded step is blocked. If freeze starts after the file was published, the receipt stays pending; a later admitted recovery recognizes the exact after-version and records completion without repeating the file write. No solver, provider or listener runs during this recovery, and committed canonical data/outcomes are not undone.

Seven `residualEffects.test.js` tests cover missing capability, freeze at the sink, currentness change after an async yield, source movement before/after publication, receipt interruption and temporary-file cleanup. A real router/SQLite fixture proves that a frozen resolver read cannot publish a pending required residual or acknowledge it. Cancelling the freeze with a new writer epoch allows the recorded operation to resume; all first-write latches and original source bytes remain unchanged. The mounted rehearsal and authority tests pass with these guards.

The migration boundary rejects direct imports of the residual publisher outside the central authority router (test fixtures are exempt). General production recovery/publication commands and the remaining complete quiescence/lifecycle matrix are still required before Package B/C certification.

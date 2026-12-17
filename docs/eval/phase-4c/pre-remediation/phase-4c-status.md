# Phase 4C implementation status

Implemented and technically accepted on `phase/4c-narrator-direction`. **Human narrative-quality disposition: MIXED, with material limitations.** Technical completion does not certify clean narrator-direction quality. No independent review, merge, tag, Phase 5 work or real campaign conversion was performed.

| Package | Disposition |
| --- | --- |
| P1 | Implemented. Original checkpoint retained; only P2-consumed contracts and integration seams reverified before continuation. |
| P2 | Implemented; internal gate and final cross-package validation passed. |
| P3 | Technical evaluation complete: evaluator, scale/static/baseline evidence, controlled live comparison and actual human observations recorded. Open narrative-quality findings remain attached. |

R01-R16 pass for their approved technical acceptance scope. The [acceptance matrix](phase-4c/acceptance-matrix.json) now derives COMPLETE after receiving the user's actual human observations. R16 requires the live comparison and observation collection; neither it nor the roadmap defines a stylistic or addressed-NPC responsiveness threshold. The [human review](phase-4c/human-live-review.md) remains MIXED, not an unqualified quality PASS. Ready for the user's fresh Sol High review with those findings attached; that independent review has not been performed.

The implementation binds the initial durable draft before payload construction, atomically stores its immutable snapshot/consumption/outcome/latches, and reuses it for retries, swipes, restart and Continue. Explicit scene/session boundaries, narrator UI, reviewed Ask-GM/Absolute Command handoffs and pending continuity are implemented. Host guidance is protected at supported contribution boundaries, historical/imported instructions are inert in both profiles, and the existing six-core authority/Phase 3 acceptance semantics are preserved. Copied/restored bindings are historical inspection data; discard/new draft is required in the new generation. Legacy cohorts retain disclosed disabled controls until adoption/resumption.

Validation:

- T1-T9: 72/72 source-linked evaluator tests, repeated with byte-identical normative output. SHA-256 `5de2d47f34607f263a95eb071943026842dd62b9945e46de15190ed6122a9238`.
- One full application cycle plus affected reruns: effective 6523 passed, three existing skips, zero unresolved failures. The original two failures and the 17-test repair rerun are retained, rather than relabelled an entirely green full rerun.
- Engine 479/479; contracts, purity, build, writer/inference/migration gates, i18n, changed-file lint, writer projection determinism and diff checks pass. Graph script is absent; no rebuild claimed.
- Native scale: 0/250/3000 accepted turns and 1000 terminal notes per fixture; active selection stays at nine queries (three indexed scope queries), three active rows, no accepted-text change. Timing/DB/WAL samples are separate from normative proof.
- Phase 0 baseline remains VALID with its reviewed shared-narrator visibility violation; five scenarios byte-stable. Constrained seven-scenario determinism passes; baseline remains UNPINNED. Phase 2 and Phase 3 pass (Phase 3: 312 tests). Phase 4 declared scope passes and repeats byte-stably; its historical completion loader remains stale-source INCOMPLETE. Earlier baselines/live observations were not repinned or re-labelled current.

The [controlled live report](phase-4c/live-smoke.md) records fresh seven-turn control and overlay runs: fourteen Story calls/attempts, fourteen accepted/reopened outputs, all hashes matching, zero transport failures and no vectors/background models. Actual reference setup: Gemma Q4_K_M, Ollama 0.40.22, RX 9070 XT, 31 reported offloaded layers, 8K context, 512 output limit. Control began cold after the approval delay; overlay began warm. Control turn 7 reached 8190 prompt tokens and returned two completion tokens. Tokenizer estimates do not guarantee the provider's output reserve; no setting was changed to pass this smoke. Natural-language compliance is not inferred from SQL checks. The user reviewed all fourteen outputs: style/coherence partially pass, scope has limited behavioral confirmation, agency passes with responsiveness concerns, repetition remains moderate, and factual-change nonapplication passes with evidence limitations. Control turn 7 is a coherent-response failure even though its storage hashes match.

Evidence: [deterministic evaluator](phase-4c/narrator-direction.json), [final validation](phase-4c/validation.json), [import exclusions](phase-4c/import-report.json), [scale samples](phase-4c/performance.json), [exact accepted outputs](phase-4c/live-outputs.md). Raw prompts/calls remain ignored under `.eval-output/phase4c-live/`.

The [targeted investigation](phase-4c/human-review-investigation.md) confirms that the Mira-directed actions and active Mira context reached the model on overlay turns 2/6. Existing default rules expose the literal name-format template in both arms; the specific echo's cause is unproven. The placeholder and responsiveness findings remain open, alongside repetition/header concerns and the confirmed context-limit narrative failure. This is not a clean demonstration of narrator-direction quality.

Next step: user launches the fresh independent Sol High review with the mixed human assessment and open findings attached. Only review/evidence metadata changed for this follow-up; original live outputs, baseline files, runtime source, source digest and deterministic evaluator hash remain unchanged. No additional inference was run. Phase 7 factual correction, Phase 9 packing and Phase 10 arbitrary-code containment remain deferred.

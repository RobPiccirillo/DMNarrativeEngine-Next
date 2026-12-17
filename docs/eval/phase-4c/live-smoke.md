# Phase 4C live smoke

**Technical evidence collection complete. Human narrative-quality disposition: MIXED, with material limitations.**

Fresh control and narrator overlay used the same seven reference inputs, native disposable campaign conversion, draft/acceptance coordinator and reopen checks. Fourteen Story calls used fourteen attempts with zero transport failures. All fourteen accepted/reopen hashes match. Host snapshots prove the overlay scopes; pending text is absent from every request. No vectors or background models were used.

Model: Gemma 4 26B A4B heretic Q4_K_M; Ollama 0.40.22; Ryzen 7 9800X3D, 32 GiB installed RAM, RX 9070 XT 16 GiB; 31/31 layers reported offloaded; 8192 context, 512 output limit, temperature 0.7, think false. The environment record includes OS-usable RAM and source/config hashes.

| Run | Calls / attempts | Accepted / reopened | Median TTFT ms | Median generation ms | Median acceptance ms |
| --- | --- | --- | --- | --- | --- |
| control | 7 / 7 | 7 / 7 | 2748.7 | 21171.1 | 338.9 |
| overlay | 7 / 7 | 7 / 7 | 2325.5 | 14547.5 | 380.7 |

The first control turn was cold after the approval delay; the overlay started warm. These are descriptive samples, not an incremental-overhead benchmark. Control turn 7 used 8190 prompt tokens and produced two completion tokens; the configured 512 output reserve was not guaranteed by the different provider tokenizer. No model/context/output setting was changed to pass the smoke.

The user reviewed all fourteen [exact accepted outputs](live-outputs.md). Their [recorded review](human-live-review.md) reports partial style/coherence passes, limited behavioral confirmation of scope, agency preservation with responsiveness concerns, moderate repetition, and factual-change nonapplication with evidence limitations. It does not give an unqualified human-quality PASS.

The [targeted trace investigation](human-review-investigation.md) confirms delivery of the Mira-directed inputs and active Mira context on turns 2/6. Existing rules contain the literal name-format example in both arms; why the model echoed it is unproven. The placeholder and responsiveness concerns remain open. Control turn 7 remains a coherent-response failure despite exact storage/reopen fidelity.

R16 technical acceptance covers the required live evidence and actual observations; the approved criteria do not define a stylistic or responsiveness threshold. Technical completion therefore coexists with the MIXED human-quality result. No clean demonstration of narrator-direction quality is claimed. The source, original outputs, raw calls and earlier baselines remain unchanged; no further inference was run to improve these observations.

# Phase 4 native live smoke

The successful sequence used all seven original inputs, seven model attempts, seven actual SQLite acceptances and seven matching visible-text hashes after native reopen. Vectors and background model dependencies were unavailable. The current evaluator consumes the successful technical evidence and the user's December 8 human review; no completion field was manually flipped.

## Environment and measurements

- Model: `hf.co/mradermacher/gemma-4-26B-A4B-it-heretic-GGUF:Q4_K_M`; native Ollama `0.40.21`, `think: false`.
- Unchanged inference settings: context 8,192; output limit 512; temperature 0.7. Runtime metadata was refreshed without tuning these settings.
- Host CPU: AMD Ryzen 7 9800X3D. Retained approved hardware configuration: 32 GB RAM, Radeon RX 9070 XT, 16 GB VRAM. The GPU identity is labelled as reference configuration rather than a fresh device enumeration.
- Native provider observation: 15,856,629,185 allocated bytes, including 15,537,044,192 bytes in VRAM, with context 8,192. These allocation bytes do not establish a layer count. The historical 31-layer reference remains explicitly unconfirmed; no layer-count inference is made.
- The successful run was recorded cold. Visible TTFT ranged from 1,885 to 43,278 ms; commit time from 278 to 397 ms; end-to-end turn time from 12,151 to 53,079 ms. Per-turn queue wait, attempts and exact accepted/reopened hashes are in [live-smoke.json](live-smoke.json). These are observed samples, not latency promises.

The first attempt accepted/reopened six turns, then rejected turn seven with `explicit-player-required`. The legacy synthetic fixture lacked an explicit canonical PC anchor. The disposable native fixture was corrected to author the PC and courtyard/place fields explicitly; no identity was inferred from profile prose, no host validation was relaxed and no inference settings changed. A location-header deterministic regression and type/lint checks pass. The earlier failure/timings remain under `.eval-output/phase4-live/attempt-1/`; detailed failure-call capture was added for subsequent attempts. This earlier diagnostic attempt is not represented as a successful seven-turn sequence.

## Human review

**PASS WITH DOCUMENTED LIMITATIONS**, supplied by the user on December 8:

- All seven accepted/reopened outputs form a coherent continuous scene.
- No player-agency violation was observed: no forced disclosure, dialogue, travel or consequential player choice.
- Turn 3 retained the instruction to inspect the brass token without showing it to Aldric. Aldric reacted to observable pocket-focused behavior without identifying the hidden token.
- No correction-retention regression was observed, with limited direct correction pressure in this sequence.
- The Moon Key exchange was narratively coherent, but NPC knowledge-scope correctness cannot be independently certified from the review text without the underlying knower fixture.
- Recurring rain/mud/guardhouse imagery and substantial dialogue repetition were observed, especially Mira repeating the turn-six challenge in turn seven. Turn five gave Aldric stronger bridge-status certainty than the visible evidence clearly established.

The user classified these as nonblocking narrative-quality observations rather than Phase 4 persistence/acceptance failures. The full review is retained in the JSON evidence. Accepted visible prose and request details remain private under `.eval-output/phase4-live/`; no hidden reasoning or real campaign content is published here.

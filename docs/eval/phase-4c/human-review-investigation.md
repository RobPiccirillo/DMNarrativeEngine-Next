# Phase 4C targeted human-findings investigation

The user's [human review](human-live-review.md) is **mixed, with material narrative-quality limitations**. This investigation checks the existing requests and fixture for the reported placeholder and missed interactions. It is not another live run or an independent implementation review.

| Finding | Existing evidence | Disposition |
| --- | --- | --- |
| Literal `[**Name**]` in overlay turn 1 | The existing default rules contain literal name-format examples, including `[**Name**]: "Dialogue"`, in both arms' first requests. Neither the narrator profile nor its directions contain the placeholder. | Visible quality defect remains open. Template echo is plausible; causation and a narrator interpolation defect are unproven. |
| Mira interactions missed on overlay turns 2 and 6 | Each exact Mira-directed action is in the final user message after the narrator envelope. `[MIRA]` is present in active NPC context on both turns in both arms. | Responsiveness concern remains open. The traces do not support missing action delivery or omitted Mira context as the cause. They do not establish why the model failed to respond appropriately. |
| Truncated control turn 7 | Provider usage is 8190 prompt tokens plus two completion tokens at an 8192 context. | Confirmed narrative failure at the context ceiling. Successful acceptance/reopen only proves storage fidelity. |

All fourteen recorded requests retain their current player input. The pending Mira/Moon Key claim is absent from all fourteen prompts. Stored snapshots retain the expected next-turn/scene/session selection. Those are technical trace findings; prose alone neither proves these invariants nor demonstrates the behavioral cause of expiration.

The existing fixture supplies sparse NPC characterization, and this is one stochastic comparison. These facts limit causal attribution; they do not excuse the reported quality defects or prove that the overlay caused them. No rule, fixture, output or baseline was changed to improve the result.

## Acceptance interpretation

The approved plan's R16/T10 requires the fixed live comparison, native acceptance/reopen, call/timing/prompt evidence and actual human observations. T10 explicitly says the smoke cannot certify perfect prose compliance. The roadmap's Phase 4C acceptance criteria concern trusted-direction separation, exact consumption/expiration, factual-change deferral, bounded routing and no added normal inference. Neither source defines a stylistic or addressed-NPC responsiveness pass threshold.

Accordingly, R16 can pass **technical evidence and human-observation collection**, while the human narrative-quality result stays **MIXED**. No criterion requiring demonstrated responsiveness or consistent stylistic compliance has been silently marked passing: those claims are not established, and the quality findings remain open. This is not a clean demonstration of narrator-direction quality.

Evidence and bounded request checks: [investigation JSON](human-review-investigation.json). Original exact accepted outputs remain in [live outputs](live-outputs.md). Phase 4C is ready for the user's independent Sol High review with these limitations explicitly attached; that review has not been performed here.

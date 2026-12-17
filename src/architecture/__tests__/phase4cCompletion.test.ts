import { it,expect } from 'vitest';
// @ts-expect-error Node evaluator evidence module has no frontend declaration.
import { deriveNarratorCompletion,requiredRemediationEvidence,isRetainedNarratorSmoke } from '../../../scripts/phase4c/completion-evidence.mjs';

const tests=()=>Object.entries(requiredRemediationEvidence as Record<string,string[]>).map(([id,names])=>({id,assertions:names.map(name=>({name,status:'passed'}))}));
const rows=()=>Array.from({length:16},(_,index)=>({id:'R'+String(index+1).padStart(2,'0'),status:'PASS'}));
it('requires every named rename/restore/process and UI regression before Phase 4C completion',()=>{
    const valid={tests:tests(),rows:rows(),repeatVerified:true,finalValid:true};
    expect(deriveNarratorCompletion(valid).phase4Completion).toBe('COMPLETE');
    for(const suite of valid.tests) for(const assertion of suite.assertions) {
        assertion.status='failed';expect(deriveNarratorCompletion(valid).phase4Completion).toBe('INCOMPLETE');assertion.status='passed';
    }
    expect(deriveNarratorCompletion({...valid,tests:[]}).phase4Completion).toBe('INCOMPLETE');
});
it('cannot complete with stale validation, missing repeat or an unresolved acceptance row',()=>{
    const valid={tests:tests(),rows:rows(),repeatVerified:true,finalValid:true};
    for(const patch of [{repeatVerified:false},{finalValid:false},{rows:[{id:'R01',status:'BLOCKED'}]},{rows:[]},{rows:rows().map(row=>({...row,id:'R01'}))}])expect(deriveNarratorCompletion({...valid,...patch}).phase4Completion).toBe('INCOMPLETE');
});
it('retains only the exact prior reviewed MIXED smoke without changing its source identity',()=>{
    const live={sourceDigest:'e778c26d4482c6149fffd893d2e7392e8683df833ae29b0070973660d534f10d',humanQualityStatus:'MIXED',humanReview:{unqualifiedHumanQualityPass:false}},hash='6d7cb744c7f08e73e9f9ce142303c2e82bf24fd954139da80e58b6322983a2a3';
    expect(isRetainedNarratorSmoke(live,hash)).toBe(true);
    expect(isRetainedNarratorSmoke(live,'forged')).toBe(false);
    expect(isRetainedNarratorSmoke({...live,sourceDigest:'new-source'},hash)).toBe(false);
    expect(isRetainedNarratorSmoke({...live,humanQualityStatus:'PASS'},hash)).toBe(false);
});

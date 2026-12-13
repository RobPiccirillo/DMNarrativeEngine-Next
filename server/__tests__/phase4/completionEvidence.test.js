import { it,expect } from 'vitest';
import { deriveAuthorityCompletion,loadClosureEvidence,blockerPassed } from '../../../scripts/phase4/completion-evidence.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

it('derives every R/AC/X disposition and refuses completion without current native test and final validation evidence',()=>{
    const result=deriveAuthorityCompletion({ fixtures:[],productionFixtures:[],closure:{ valid:false,reason:'not-run',suites:[] } });
    expect(result.phase4Completion).toBe('INCOMPLETE'); expect(result.acceptanceRows).toHaveLength(32);
    expect(new Set(result.acceptanceRows.map(row=>row.id)).size).toBe(32);
    expect(result.acceptanceRows.every(row=>row.status==='INCOMPLETE' && row.missing.length>0)).toBe(true);
    expect(result.unfulfilled).toContain('final-closure:not-run'); expect(result.unfulfilled).toContain('AC10');
});
it('requires runtime blocker evidence and rejects the reproduced unbounded receipt pattern',()=>{
    for(const id of ['C1','C2','C3']) expect(blockerPassed(id,[])).toBe(false);
    const result=deriveAuthorityCompletion({ fixtures:[],productionFixtures:[],closure:{ valid:true,suites:[] } });
    for(const id of ['C1','C2','C3']) expect(result.unfulfilled).toContain(id);
    const evidence={ fixture:'mounted-history-blocker-remediation',C3:{ status:'PASS',large:{ history:3000,indexRows:3000,recentMessages:200,outcomeLookups:3090,receiptOriginLookups:3100,preparedQueries:6392 },explicitHistoricalOutcome:'exact-original' } };
    expect(blockerPassed('C3',[evidence])).toBe(false);
    Object.assign(evidence.C3.large,{ outcomeLookups:100,receiptOriginLookups:100,preparedQueries:400,indexOutcomeLookups:0,indexReceiptOriginLookups:0 });
    expect(blockerPassed('C3',[evidence])).toBe(true);
});
it('does not accept a manually asserted validation bit in place of checksummed current-source artifacts',()=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'phase4-completion-evidence-'));
    try {
        expect(loadClosureEvidence(root).valid).toBe(false);
        fs.mkdirSync(path.join(root,'.eval-output/phase4'),{ recursive:true });
        fs.writeFileSync(path.join(root,'.eval-output/phase4/final-validation.json'),JSON.stringify({ phase4Completion:'COMPLETE',valid:true }));
        expect(loadClosureEvidence(root).valid).toBe(false);
    } finally {
        if(path.dirname(root)!==path.resolve(os.tmpdir()) || !path.basename(root).startsWith('phase4-completion-evidence-')) throw new Error('unsafe-evidence-test-cleanup');
        fs.rmSync(root,{ recursive:true,force:true });
    }
});

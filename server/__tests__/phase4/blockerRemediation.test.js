import { it,expect } from 'vitest';
import { evaluateHistoryBlockers } from './blockerEvidence.mjs';

it('C1 rejects destructive accepted history unchanged and C3 bounds mounted native hydration at 3000 turns',async()=>{
    const evidence=await evaluateHistoryBlockers((condition,code)=>expect(condition,code).toBe(true));
    expect(evidence.C1.status).toBe('PASS'); expect(evidence.C3.status).toBe('PASS');
    console.log(JSON.stringify(evidence));
},120000);

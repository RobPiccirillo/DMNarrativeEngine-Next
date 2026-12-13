import { it,expect } from 'vitest';
import { verifyPrivateRoots } from '../../../scripts/phase4/private-root-evidence.mjs';
it('C2 denies configured private roots using the actual Vite access predicate',async()=>{
    await verifyPrivateRoots((condition,code)=>expect(condition,code).toBe(true));
});

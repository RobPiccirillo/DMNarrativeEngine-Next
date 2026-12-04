import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { expect,it } from 'vitest';
import { acquireLease } from '../../lib/dataDirectoryLease.js';
import { acquireCampaignOperationLease } from '../../services/canonicalAuthority/campaignOperationLease.js';
import { createShadowLifecycle } from '../../services/canonicalAuthority/shadowLifecycle.js';
import { createGenerationRestore } from '../../services/canonicalAuthority/generationRestore.js';
import { createGenerationRollback } from '../../services/canonicalAuthority/generationRollback.js';

it('excludes competing production conversion, restore and rollback work with one campaign lease before domain access',async()=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'phase4-operation-lease-')),lifetimeLease=acquireLease(root,'application-server');
    let held,other;
    try {
        held=acquireCampaignOperationLease(root,'source'); other=acquireCampaignOperationLease(root,'other');
        const inaccessible=new Proxy({}, { get(){ throw new Error('unexpected-domain-access'); } }),input={ dataRoot:root,lifetimeLease,authority:inaccessible,freeze:inaccessible };
        await expect(createShadowLifecycle(input).prepare('source',{ requestId:randomUUID(),freezeToken:'unavailable' })).rejects.toThrow('lease-busy');
        await expect(createGenerationRestore(input).restore('source',{ requestId:randomUUID(),timestamp:'1',freezeToken:'unavailable' })).rejects.toThrow('lease-busy');
        await expect(createGenerationRollback(input).rollback('source',{ requestId:randomUUID(),freezeToken:'unavailable' })).rejects.toThrow('lease-busy');
        held.release(); held=acquireCampaignOperationLease(root,'source');
    } finally {
        held?.release(); other?.release(); lifetimeLease.release();
        if(path.dirname(root)!==path.resolve(os.tmpdir()) || !path.basename(root).startsWith('phase4-operation-lease-')) throw new Error('unsafe-lease-cleanup'); fs.rmSync(root,{ recursive:true,force:true });
    }
});
it('honors earlier checkpoint lifecycle leases without stealing or silently bypassing them',()=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'phase4-operation-lease-')); let previous,current;
    try {
        previous=acquireLease(path.join(root,'authority/campaign-operations/source'),'campaign-lifecycle','.operation.lease');
        expect(()=>acquireCampaignOperationLease(root,'source')).toThrow('lease-busy');
        previous.release(); current=acquireCampaignOperationLease(root,'source');
    } finally {
        previous?.release(); current?.release();
        if(path.dirname(root)!==path.resolve(os.tmpdir()) || !path.basename(root).startsWith('phase4-operation-lease-')) throw new Error('unsafe-lease-cleanup'); fs.rmSync(root,{ recursive:true,force:true });
    }
});

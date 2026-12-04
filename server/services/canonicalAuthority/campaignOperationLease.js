import fs from 'node:fs';
import path from 'node:path';
import { acquireLease,inspectLease } from '../../lib/dataDirectoryLease.js';
import { fail } from '../../repositories/live/value.js';

/** One durable admission lease for all long campaign lifecycle operations. */
export function acquireCampaignOperationLease(dataRoot,id) {
    if(typeof id!=='string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(id)) fail('invalid-storage-key');
    const root=path.resolve(dataRoot),directory=path.join(root,'authority/campaign-lifecycle',id);
    if(fs.existsSync(root) && fs.lstatSync(root).isSymbolicLink()) fail('campaign-operation-symlink');
    let current=root;
    for(const part of ['authority','campaign-lifecycle',id]) { current=path.join(current,part); if(fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) fail('campaign-operation-symlink'); }
    // Earlier checkpoint leases also require explicit exact-token recovery.
    for(const [family,name] of [['campaign-operations','.operation.lease'],['restore-operations','.restore.lease']]) {
        let legacy=root; for(const part of ['authority',family,id,name]) { legacy=path.join(legacy,part); if(fs.existsSync(legacy) && fs.lstatSync(legacy).isSymbolicLink()) fail('campaign-operation-symlink'); }
        if(fs.existsSync(path.join(root,'authority',family,id,name+'.guard'))) fail('lease-busy');
        if(inspectLease(path.join(root,'authority',family,id),name)) fail('lease-busy');
    }
    return acquireLease(directory,'campaign-lifecycle','.operation.lease');
}

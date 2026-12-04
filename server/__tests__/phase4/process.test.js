import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach,it,expect } from 'vitest';
import { createStableId } from '@narrative/engine/contracts/identity';
import { openLiveCampaignDb,liveTransaction } from '../../db/liveCampaignDb.js';
import { CampaignRepository } from '../../repositories/live/CampaignRepository.js';
import { AuthorityRepository } from '../../repositories/live/AuthorityRepository.js';
import { createMutationService } from '../../services/canonicalAuthority/mutationService.js';

const roots=[];
afterEach(()=>{ for (const root of roots.splice(0)) { if (path.dirname(path.resolve(root))!==path.resolve(os.tmpdir()) || !path.basename(root).startsWith('phase4-process-')) throw new Error('unsafe-test-cleanup'); fs.rmSync(root,{ recursive:true,force:true }); } });
it('terminates native processes after every mutation statement and recovers all-or-none including a lost successful response',()=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'phase4-process-')); roots.push(root);
    const base=path.join(root,'base.sqlite'),db=openLiveCampaignDb({ file:base,mode:'create-candidate' }),repo=new CampaignRepository(db),campaign=repo.initialize({ adoptionDigest:'a',incarnation:'i',generation:'g',nonce:'n' }),authority=new AuthorityRepository(db,campaign);
    liveTransaction(db,()=>{ authority.transition('verify',{ proofDigest:'proof' }); authority.transition('prepare-cutover'); authority.transition('commit-cutover',{ nextEpoch:2 }); authority.openReadiness({ status:'verified',artifactDigest:'backup',controlGeneration:3,head:null }); });
    const binding=repo.binding(),command={ campaignId:campaign,commandId:createStableId({ kind:'command',campaign,namespace:'test',key:'once' }),domainId:'identity-control',kind:'entity.create',provenance:{ origin:'current-user-action' },expectedOwner:'sqlite.identity',expectedFormatEpoch:2,expectedVersion:{ mode:'create-if-absent' },idempotency:{ mode:'command-id' },payload:{ kind:'entity.create',entityKind:'npc',name:'Synthetic',controller:'engine',primaryPc:false } };
    db.close();
    function run(label,killAfter) {
        const file=path.join(root,label+'.sqlite'),job=path.join(root,label+'.json'); fs.copyFileSync(base,file);
        fs.writeFileSync(job,JSON.stringify({ file,binding,command,killAfter }));
        const child=spawnSync(process.execPath,[path.resolve('server/__tests__/phase4/mutationCrashChild.mjs'),job],{ encoding:'utf8',timeout:15000,windowsHide:true });
        return { child,file };
    }
    const measured=run('measure',null); expect(measured.child.status,measured.child.stderr).toBe(0);
    const { writes }=JSON.parse(measured.child.stdout); expect(writes).toBeGreaterThan(8);
    for (const point of [...Array.from({ length:writes },(_,index)=>index+1),'committed']) {
        const { child,file }=run('prefix-'+point,point); expect(child.status).not.toBe(0);
        const recovered=openLiveCampaignDb({ file,mode:'open-live',binding });
        try {
            const committed=point==='committed';
            expect(recovered.prepare('SELECT count(*) n FROM entities').get().n).toBe(Number(committed));
            expect(recovered.prepare('SELECT count(*) n FROM command_outcomes').get().n).toBe(Number(committed));
            expect(recovered.prepare('SELECT sum(first_write) n FROM domain_authority').get().n).toBe(committed?6:0);
            if (committed) expect(createMutationService({ db:recovered }).apply(command,{ nonce:'stale' }).status).toBe('duplicate');
        } finally { recovered.close(); }
    }
},30000);

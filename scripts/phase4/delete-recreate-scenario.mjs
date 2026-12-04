import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import express from 'express';
import request from 'supertest';
import { acquireLease } from '../../server/lib/dataDirectoryLease.js';
import { createCampaignFreeze } from '../../server/services/canonicalAuthority/campaignFreeze.js';
import { createAuthorityRouter } from '../../server/services/canonicalAuthority/router.js';
import { createEmptyCampaignLifecycle } from '../../server/services/canonicalAuthority/emptyCampaign.js';
import { createGenerationDelete } from '../../server/services/canonicalAuthority/generationDelete.js';
import { createCanonicalEmptyCampaignRoutes } from '../../server/routes/canonicalEmptyCampaign.js';
import { createCanonicalDeleteRoutes } from '../../server/routes/canonicalDelete.js';
import { createCampaignFreezeRoutes,campaignFreezeRequestScope } from '../../server/routes/campaignFreeze.js';
import { createCanonicalAuthorityRoutes,rejectRetiredLegacyRoutes } from '../../server/routes/canonicalAuthority.js';
import { createStorageCatalog } from '../../server/services/canonicalAdoption/storageCatalog.js';
import { inspectRecoveryState } from '../../server/repositories/live/BackupRepository.js';
import { proveLiveRecoveryArtifact } from '../../server/services/canonicalAuthority/isolatedProof.js';
import { canonical } from '../../server/repositories/live/value.js';

export async function evaluateDeleteRecreate(assert) {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'phase4-delete-recreate-eval-')),directory=path.join(root,'campaigns'),timings={},proofs=new Set();
    fs.mkdirSync(directory); const legacy=Buffer.from('{"id":"legacy","name":"Never converted"}'); fs.writeFileSync(path.join(directory,'legacy.json'),legacy);
    const lease=acquireLease(root,'application-server'),freeze=createCampaignFreeze({ dataRoot:root }),authority=createAuthorityRouter({ dataRoot:root,guardWrite:id=>freeze.assertWrite(id),recoveryFence:(id,token)=>freeze.assertFrozen(id,token),admissionFence:id=>freeze.openFence(id) });
    const empty=createEmptyCampaignLifecycle({ dataRoot:root,lifetimeLease:lease,authority,freeze,enabled:true }),deletion=createGenerationDelete({ dataRoot:root,lifetimeLease:lease,authority,freeze,enabled:true });
    const app=express(); app.use(express.json()); app.use(createCanonicalEmptyCampaignRoutes(empty)); app.use(createCanonicalDeleteRoutes(deletion)); app.use(createCampaignFreezeRoutes({ freeze,directory,authority }));
    app.use('/api/campaigns/:id',campaignFreezeRequestScope(freeze)); app.use(createCanonicalAuthorityRoutes(authority)); app.use('/api/campaigns/:id',rejectRetiredLegacyRoutes(authority));
    async function call(method,suffix,body,expected=200,token) {
        let pending=request(app)[method]('/api/campaigns/subject'+suffix).set('X-Campaign-Session','first').set('X-Campaign-Writer-Epoch',String(freeze.inspect('subject').epoch));
        if(token) pending=pending.set('X-Phase3-State-Token',encodeURIComponent(JSON.stringify(token)));
        const response=await pending.send(body); assert(response.status===expected,`delete-recreate-http-${suffix}:${response.status}:${response.body.code ?? 'unexpected'}`); return response.body;
    }
    async function measured(name,action) { const start=performance.now(),result=await action(); timings[name]=Math.round((performance.now()-start)*1000)/1000; return result; }
    function collectProofs() {
        for(const family of ['empty-campaign-operations','delete-operations']) {
            const base=path.join(root,'authority',family,'subject'); if(!fs.existsSync(base)) continue;
            for(const id of fs.readdirSync(base)) {
                const file=path.join(base,id,'operation.json'); if(!fs.existsSync(file)) continue;
                const record=JSON.parse(fs.readFileSync(file,'utf8'));
                for(const workspace of [record.proofWorkspace,...(record.recoveryWorkspaces ?? [])].filter(Boolean)) proofs.add(workspace);
            }
        }
    }
    try {
        const creationId=randomUUID(); await call('post','/authority/new-empty',{ requestId:creationId,name:'Initial incarnation' });
        for(const session of ['first','second']) freeze.register('subject',session);
        const token=authority.stateToken('subject'),command={ requestId:randomUUID(),value:[{ id:'old-actor',name:'Old actor stays quarantined' }] };
        await call('post','/core/collections/npcs',command,200,token);
        const old=authority.resolve('subject'); assert(old.firstWrite && old.stage==='retired','delete-eval-old-latch-missing');
        const assets=path.join(directory,'subject'); fs.mkdirSync(assets); fs.writeFileSync(path.join(assets,'shared.png'),'retained-shared-asset');
        const frozen=await call('post','/authority/freeze/prepare',{});
        for(const session of ['first','second']) await call('post','/authority/freeze/acknowledge',{ session,token:frozen.token,drained:true });
        const deleteBody={ requestId:randomUUID(),freezeToken:frozen.token,storage:old.storage };
        const deleted=await measured('productionDeleteWithNativeRecoveryProofMs',()=>call('post','/authority/delete',deleteBody));
        assert(deleted.stage==='deleted' && authority.campaignMetadata().length===0,'delete-eval-publication-not-closed');
        const closed=await call('get','/authority/status',undefined,409); assert(closed.code==='campaign-lifecycle-closed','delete-eval-legacy-fallback');
        const retained=inspectRecoveryState(path.join(root,...deleted.quarantine.split('/'),'root/generations',old.storage.generation,'campaign.sqlite'));
        assert(retained.control.every(row=>row.stage==='retired' && row.first_write===1),'delete-eval-old-control-lost');
        await call('post','/authority/new-empty',{ requestId:randomUUID(),name:'Implicit filename reuse' },409);
        const recreated=await measured('productionRecreateWithGenesisRecoveryProofMs',()=>call('post','/authority/recreate',{ requestId:randomUUID(),name:'Fresh incarnation',deletedIncarnation:old.storage.incarnation,assetDisposition:'preserve-shared' }));
        const current=authority.resolve('subject');
        assert(recreated.stage==='ready' && ['campaignId','incarnation','generation','nonce'].every(key=>current.storage[key]!==old.storage[key]),'delete-eval-old-identity-reused');
        assert(current.initialization==='new-empty' && !current.firstWrite && authority.readStory('subject',{ limit:25 }).rows.length===0 && authority.readFamily('subject','npcs').length===0,'delete-eval-old-fiction-attached');
        for(const session of ['first','second']) freeze.register('subject',session);
        const stale=await call('post','/core/collections/npcs',command,409,token); assert(stale.code==='canonical-state-version-conflict','delete-eval-stale-command-not-rejected');
        assert((await call('post','/authority/new-empty',{ requestId:creationId,name:'Initial incarnation' },409)).code==='historical-campaign-initialization','delete-eval-old-creation-attached');
        const retry=await call('post','/authority/delete',deleteBody); assert(retry.incarnation===old.storage.incarnation && canonical(authority.resolve('subject').storage)===canonical(current.storage),'delete-eval-old-delete-applied-to-new-incarnation');
        const catalog=createStorageCatalog(root); assert(catalog.read().tombstones.length===1 && catalog.read().tombstones[0].incarnation===old.storage.incarnation,'delete-eval-tombstone-forgotten');
        const backup=await measured('recreatedGenerationNativeBackupMs',()=>call('post','/backup',{ label:'Recreated coherent generation' }));
        const artifact=path.join(root,'backups/canonical',current.storage.incarnation,backup.artifactKey),catalogMember=JSON.parse(fs.readFileSync(path.join(artifact,'catalog.json'),'utf8'));
        assert(catalogMember.tombstones.length===1 && catalogMember.tombstones[0].incarnation===old.storage.incarnation,'delete-eval-backup-lost-tombstone');
        const isolated=await measured('recreatedGenerationIsolatedRuntimeProofMs',()=>proveLiveRecoveryArtifact({ backup:artifact,unavailableRoots:[root],forbiddenRoots:[process.cwd()] })); proofs.add(isolated.workspace);
        assert(isolated.proof.productionRuntime.status==='verified-playable-reads' && isolated.proof.productionRuntime.catalogTombstones===1,'delete-eval-isolated-lifecycle-history-lost');
        authority.close(); const reopened=await measured('recreatedGenerationReopenMs',()=>authority.resolve('subject'));
        assert(canonical(reopened.storage)===canonical(current.storage) && !reopened.firstWrite,'delete-eval-reopen-moved-control');
        assert(fs.readFileSync(path.join(assets,'shared.png'),'utf8')==='retained-shared-asset' && fs.readFileSync(path.join(directory,'legacy.json')).equals(legacy) && !authority.resolve('legacy').adopted,'delete-eval-shared-or-legacy-bytes-changed');
        return { projection:{ fixture:'mounted-host-delete-recreate',deletion:'native-proof-fenced-whole-root-quarantine',oldLatch:'retained-all-core-retired',publication:'durable-closed-incarnation-tombstone',recreation:'explicit-fresh-direct-sql-genesis',newIdentity:'campaign-incarnation-generation-nonce-all-fresh',oldFiction:'not-attached',oldCommand:'rejected-at-sink',oldCreation:'historical-only-rejected-for-play',oldDeleteRetry:'original-result-no-new-delete',tombstones:1,isolatedProductionRouter:'playable-reads-lifecycle-history-retained',sharedAssets:'preserved-explicitly',neverConvertedLegacy:'original-bytes-and-path',modelCalls:0,vectorCalls:0 },timingsMs:timings };
    } finally {
        authority.close(); lease.release(); collectProofs();
        for(const workspace of proofs) {
            if(path.dirname(path.resolve(workspace))!==path.resolve(os.tmpdir()) || !path.basename(workspace).startsWith('phase4-isolated-proof-')) throw new Error('unsafe-delete-eval-proof-cleanup');
            fs.rmSync(workspace,{ recursive:true,force:true });
        }
        if(path.dirname(root)!==path.resolve(os.tmpdir()) || !path.basename(root).startsWith('phase4-delete-recreate-eval-')) throw new Error('unsafe-delete-eval-cleanup'); fs.rmSync(root,{ recursive:true,force:true });
    }
}

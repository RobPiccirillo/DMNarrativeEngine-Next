import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { acquireLease } from '../../server/lib/dataDirectoryLease.js';
import { createAuthorityRouter } from '../../server/services/canonicalAuthority/router.js';
import { createCampaignFreeze } from '../../server/services/canonicalAuthority/campaignFreeze.js';
import { createEmptyCampaignLifecycle } from '../../server/services/canonicalAuthority/emptyCampaign.js';
import { createContinuationImport } from '../../server/services/canonicalAuthority/continuationImport.js';
import { createGenerationRestore } from '../../server/services/canonicalAuthority/generationRestore.js';
import { createCanonicalRestoreRoutes } from '../../server/routes/canonicalRestore.js';
import { createCanonicalPortableRoutes } from '../../server/routes/canonicalPortable.js';
import { campaignFreezeRequestScope } from '../../server/routes/campaignFreeze.js';
import { createLiveBackupCatalog } from '../../server/services/canonicalAuthority/backupCatalog.js';
import { createStorageCatalog } from '../../server/services/canonicalAdoption/storageCatalog.js';
import { createAcceptanceCoordinator } from '../../server/services/acceptanceCoordinator.js';
import { canonicalAcceptanceCandidate } from '@narrative/engine/contracts/canonicalDraftLifecycle';
import { openLiveCampaignDb } from '../../server/db/liveCampaignDb.js';
import { getStableIdCampaign } from '@narrative/engine/contracts/identity';
import { canonical,hash,storyHash } from '../../server/repositories/live/value.js';

/** Actual mounted/native lifecycle, deliberately separate from the legacy bundle evaluator. */
export async function evaluatePortableLifecycle(assert) {
    const workspace=fs.mkdtempSync(path.join(os.tmpdir(),'phase4-portable-eval-')),hosts=[];
    function host(name) {
        const root=path.join(workspace,name),lease=acquireLease(root,'application-server'),freeze=createCampaignFreeze({ dataRoot:root });
        const authority=createAuthorityRouter({ dataRoot:root,guardWrite:id=>freeze.assertWrite(id),admissionFence:id=>freeze.openFence(id),recoveryFence:(id,token)=>freeze.assertFrozen(id,token) });
        const lifecycle=createContinuationImport({ dataRoot:root,lifetimeLease:lease,authority,enabled:true });
        const restoration=createGenerationRestore({ dataRoot:root,lifetimeLease:lease,authority,freeze });
        const app=express(); app.use(express.json({ limit:'64mb' })); app.use(createCanonicalRestoreRoutes({ authority,lifecycle:restoration }));
        app.use('/api/campaigns/:id',campaignFreezeRequestScope(freeze)); app.use(createCanonicalPortableRoutes({ dataRoot:root,authority,lifecycle,enabled:true }));
        const write=(id,fn,category='save')=>freeze.withRequest({ campaign:id,session:'renderer',epoch:freeze.read(id).epoch,category },fn);
        const value={ root,lease,freeze,authority,lifecycle,app,write }; hosts.push(value); return value;
    }
    try {
        const source=host('source'),target=host('target'),id='subject';
        await createEmptyCampaignLifecycle({ dataRoot:source.root,lifetimeLease:source.lease,authority:source.authority,freeze:source.freeze,enabled:true }).initialize(id,{ requestId:randomUUID(),name:'Portable source' });
        source.freeze.register(id,'renderer');
        const a=source.authority,save=value=>source.write(id,()=>a.saveState(id,{ requestId:randomUUID(),state:value },a.stateToken(id)));
        await source.write(id,()=>a.saveCollection(id,{ requestId:randomUUID(),family:'locations',value:[{ id:'place',name:'Harbor',description:'Presentation' }] },a.stateToken(id)));
        await source.write(id,()=>a.saveCollection(id,{ requestId:randomUUID(),family:'npcs',value:[{ id:'npc',name:'Keeper',condition:'healthy',goals:'Keep watch' }] },a.stateToken(id)));
        await save({ ...a.hydrate(id).state,context:{ ...a.hydrate(id).state.context,playerCharacter:{ id:'pc',name:'Player',isPC:true },characterProfileData:{ hp:{ current:8,max:12 } },currentPlaceId:'place',currentFeature:'dock',inventoryItems:[{ id:'item',name:'Key',qty:1,notes:'Presentation' }] },onStageNpcIds:['npc'],messages:[{ id:'user',role:'user',content:'Wait.' },{ id:'assistant',role:'assistant',content:'' }] });
        const begun=await source.write(id,()=>a.transitionDraft(id,{ action:'begin',transitionId:randomUUID(),kind:'initial',sourceMessageId:'user',assistantMessageId:'assistant',archivedUserText:'Wait.',profileId:'constrained-local-v1' },a.resolve(id).storage));
        const text='  Portable exact Story — 雪.\n',finished=await source.write(id,()=>a.transitionDraft(id,{ action:'finish',transitionId:randomUUID(),setId:begun.document.activeSetId,attemptId:begun.attempt.id,status:'completed',text,expectedVersion:begun.version },a.resolve(id).storage));
        const candidate=canonicalAcceptanceCandidate(finished.document.sets.find(row=>row.id===finished.document.activeSetId),text),storage=a.resolve(id).storage;
        const coordinator=createAcceptanceCoordinator({ directory:path.join(source.root,'campaigns'),authorityRouter:a });
        const prepared=await source.write(id,()=>coordinator.preflight(id,candidate,Object.fromEntries(['campaignId','incarnation','generation','nonce'].map(key=>[key,storage[key]]))));
        const accepted=await source.write(id,()=>coordinator.commit(id,{ ticketId:prepared.ticketId,command:prepared.command,bundle:{ groups:['stakes','prologue','pressure','location','agency','repression','bookkeeping','travel','compute'] } }));
        await source.write(id,()=>coordinator.acknowledge(id,accepted.logicalKey,accepted.outcome.head));
        const stateExport=await source.write(id,()=>a.exportState(id),'backup'),exportedState=JSON.parse(fs.readFileSync(stateExport.file,'utf8'));
        assert(exportedState.readOnly && exportedState.source.head===accepted.outcome.head && exportedState.projection.state.messages.at(-1).content===text,'portable-sql-state-export');
        const assetRoot=path.join(source.root,'campaigns/subject/scene-images'); fs.mkdirSync(assetRoot,{ recursive:true }); fs.writeFileSync(path.join(assetRoot,'retained.png'),'synthetic-asset');
        await save({ ...a.hydrate(id).state,context:{ ...a.hydrate(id).state.context,sceneImage:'/assets/campaigns/subject/scene-images/retained.png' } });
        const saved=await source.write(id,()=>a.backupCurrent(id), 'backup'),entry=createStorageCatalog(source.root).inspect(id),artifact=createLiveBackupCatalog({ dataRoot:source.root }).restoreSource(entry.binding,saved.timestamp).directory;
        const oldToken=a.stateToken(id),sourceBytes=hash(fs.readFileSync(entry.dbFile)),expectedState=a.hydrate(id).state;
        await target.lifecycle.importContinuation(id,{ requestId:randomUUID(),backup:artifact });
        const continued=target.authority.resolve(id).storage;
        assert(continued.campaignId===storage.campaignId && continued.incarnation===storage.incarnation && continued.generation!==storage.generation && continued.nonce!==storage.nonce,'portable-continuation-identity');
        assert(canonical(target.authority.hydrate(id).state)===canonical(expectedState),'portable-continuation-state');
        const replay=createAcceptanceCoordinator({ directory:path.join(target.root,'campaigns'),authorityRouter:target.authority });
        assert(canonical((await replay.recover(id,accepted.logicalKey)).outcome)===canonical(accepted.outcome),'portable-continuation-receipt');
        target.freeze.register(id,'renderer');
        let stale=false; try { await target.write(id,()=>target.authority.saveState(id,{ requestId:randomUUID(),state:expectedState },oldToken)); } catch { stale=true; }
        assert(stale,'portable-source-nonce-accepted');
        let conflict=false; try { await target.lifecycle.importContinuation(id,{ requestId:randomUUID(),backup:artifact }); } catch(error) { conflict=error.code==='conflicting-active-continuation'; }
        assert(conflict,'portable-active-continuation-conflict');
        const copyId='copy',copyRequest={ requestId:randomUUID(),backup:artifact };
        await target.lifecycle.importCopy(copyId,copyRequest);
        const copied=target.authority.resolve(copyId).storage,copyEntry=createStorageCatalog(target.root).inspect(copyId),db=openLiveCampaignDb({ file:copyEntry.dbFile,mode:'inspect-readonly' });
        try {
            assert(copied.campaignId!==storage.campaignId && copied.incarnation!==storage.incarnation,'portable-copy-campaign');
            for(const table of ['entities','items','turns','turn_revisions','draft_sets','draft_attempts','draft_revisions']) assert(db.prepare(`SELECT id FROM ${table}`).all().every(row=>getStableIdCampaign(row.id)===copied.campaignId),'portable-copy-scope-'+table);
            assert(db.prepare('PRAGMA foreign_key_check').all().length===0,'portable-copy-foreign-keys');
            assert(db.prepare('SELECT disposition FROM command_outcomes').all().every(row=>row.disposition==='historical'),'portable-copy-foreign-commands-executable');
        } finally { db.close(); }
        assert(target.authority.readStory(copyId,{ limit:25 }).rows[0].text===text,'portable-copy-visible-prose');
        assert(target.authority.hydrate(copyId).state.context.currentPlaceId==='place','portable-copy-presence');
        assert(target.authority.hydrate(copyId).state.context.inventoryItems[0].id==='item','portable-copy-holder');
        assert(target.authority.readAsset(copyId,'/assets/campaigns/subject/scene-images/retained.png',{ generation:copied.generation,nonce:copied.nonce }).bytes.toString()==='synthetic-asset','portable-copy-asset-alias');
        const frozen=target.freeze.prepare(id); target.freeze.acknowledge(id,{ session:'renderer',token:frozen.token,drained:true });
        const renamed=await request(target.app).post('/api/campaigns/subject/authority/rename').send({ requestId:randomUUID(),storage:continued,freezeToken:frozen.token,newStorageKey:'renamed' });
        assert(renamed.status===200,'portable-storage-rename');
        const current=target.authority.resolve('renamed').storage;
        assert(current.campaignId===continued.campaignId && current.incarnation===continued.incarnation && current.nonce!==continued.nonce,'portable-rename-currentness');
        let closed=false; try { target.authority.resolve(id); } catch { closed=true; } assert(closed,'portable-old-locator-open');
        target.freeze.register('renamed','renderer');
        const exported=await request(target.app).get('/api/campaigns/renamed/export').set('X-Campaign-Session','renderer').set('X-Campaign-Writer-Epoch',String(target.freeze.read('renamed').epoch));
        assert(exported.status===200 && exported.body.format==='phase4-portable-campaign-v1','portable-export');
        const imported=await request(target.app).post('/api/campaigns/import').send({ format:'phase4-portable-import-v1',mode:'copy',bundle:exported.body,storageKey:'roundtrip',requestId:randomUUID() });
        assert(imported.status===200,'portable-mounted-roundtrip');
        assert(target.authority.readStory('roundtrip',{ limit:25 }).rows[0].hash===storyHash(text),'portable-roundtrip-hash');
        assert(hash(fs.readFileSync(entry.dbFile))===sourceBytes,'portable-source-modified');
        target.authority.close(); assert(target.authority.hydrate('renamed').state.messages.at(-1).content===text,'portable-rename-reopen');
        return { fixture:'mounted-portable-continuation-copy-rename',continuation:'same-canonical-identity-original-outcomes-new-local-currentness',conflictingContinuation:'rejected',copy:'new-campaign-complete-child-scope-foreign-keys-historical-commands',presenceAndInventory:'joined-aliases-and-holder-preserved',assets:'original-url-aliases-served-from-native-artifact',rename:'root-incarnation-and-canonical-identity-retained-old-locator-closed',portableRoundtrip:'explicit-copy-lossless-story',sourceBytes:'unchanged',storyHash:storyHash(text),reopen:'passed',modelCalls:0,vectorCalls:0 };
    } finally {
        for(const h of hosts) { h.authority.close(); h.lease.release(); }
        function cleanProofs(directory) {
            if(!fs.existsSync(directory)) return;
            for(const row of fs.readdirSync(directory,{ withFileTypes:true })) {
                const file=path.join(directory,row.name);
                if(row.isSymbolicLink()) throw new Error('unsafe-portable-eval-cleanup');
                if(row.isDirectory()) cleanProofs(file);
                else if(row.name==='operation.json') {
                    const record=JSON.parse(fs.readFileSync(file,'utf8'));
                    for(const proof of [record.proofWorkspace,record.preWorkspace,record.restoreWorkspace].filter(Boolean)) {
                        if(path.dirname(path.resolve(proof))!==path.resolve(os.tmpdir()) || !path.basename(proof).startsWith('phase4-isolated-proof-')) throw new Error('unsafe-portable-proof-cleanup');
                        fs.rmSync(proof,{ recursive:true,force:true });
                    }
                }
            }
        }
        for(const h of hosts) cleanProofs(path.join(h.root,'authority'));
        if(path.dirname(workspace)!==path.resolve(os.tmpdir()) || !path.basename(workspace).startsWith('phase4-portable-eval-')) throw new Error('unsafe-portable-eval-cleanup');
        fs.rmSync(workspace,{ recursive:true,force:true });
    }
}

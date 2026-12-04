import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach,expect,it } from 'vitest';
import { readyLifecycle } from '../fixtures/lifecycleCampaign.js';
import { createAcceptanceCoordinator } from '../../services/acceptanceCoordinator.js';
import { captureSnapshot,discover } from '../../services/campaignMigration/snapshot.js';
import { captureFinalLiveSource } from '../../services/canonicalAdoption/finalCapture.js';
import { importCanonicalSnapshot } from '../../services/canonicalAdoption/import.js';
import { verifyCanonicalSnapshot } from '../../services/canonicalAdoption/verify.js';
import { readShadowSource } from '../../services/canonicalAdoption/shadowSource.js';
import { createStorageCatalog } from '../../services/canonicalAdoption/storageCatalog.js';
import { createCampaignFreeze } from '../../services/canonicalAuthority/campaignFreeze.js';
import { createAuthorityRouter } from '../../services/canonicalAuthority/router.js';
import { isolatedRestoreLiveBackup } from '../../services/canonicalAuthority/backup.js';
import { stageIsolatedBackupRuntime } from '../../services/canonicalAuthority/isolatedRuntime.js';
import { publishWholeCoreReadiness } from '../../services/canonicalAuthority/readiness.js';
import { ShadowRepository } from '../../repositories/live/ShadowRepository.js';
import { AuthorityRepository } from '../../repositories/live/AuthorityRepository.js';
import { CampaignRepository } from '../../repositories/live/CampaignRepository.js';
import { openLiveCampaignDb,liveTransaction } from '../../db/liveCampaignDb.js';
import { canonicalAcceptanceCandidate } from '@narrative/engine/contracts/canonicalDraftLifecycle';
import { acquireLease,assertOwnedLease } from '../../lib/dataDirectoryLease.js';
import { registerCampaignFreeze,registerCoreAuthority } from '../../lib/coreAuthorityBoundary.js';
import { writeJson } from '../../lib/fileStore.js';
import { canonical,digest,storyHash } from '../../repositories/live/value.js';
import express from 'express';
import request from 'supertest';
import { createCanonicalAuthorityRoutes } from '../../routes/canonicalAuthority.js';
import { campaignFreezeRequestScope } from '../../routes/campaignFreeze.js';

const roots=[],cleanup=[];
afterEach(()=>{
    for(const close of cleanup.splice(0).reverse()) close();
    for(const root of roots.splice(0)) {
        if(path.dirname(path.resolve(root))!==path.resolve(os.tmpdir()) || !path.basename(root).startsWith('phase4-rehearsal-')) throw new Error('unsafe-rehearsal-cleanup');
        fs.rmSync(root,{ recursive:true,force:true });
    }
});
const groups=['stakes','prologue','pressure','location','agency','repression','bookkeeping','travel','compute'];
it('connects frozen final capture, typed verification, both native recovery artifacts and production SQL acceptance on a disposable campaign',async()=>{
    const workspace=fs.mkdtempSync(path.join(os.tmpdir(),'phase4-rehearsal-')); roots.push(workspace);
    const dataRoot=path.join(workspace,'data'),directory=path.join(dataRoot,'campaigns'),artifactRoot=path.join(workspace,'snapshots');
    const legacy=await readyLifecycle(directory,'source','  Original accepted Story 雪.\n'),legacyCoordinator=createAcceptanceCoordinator({ directory,authorityDirectory:path.join(dataRoot,'authority') });
    const ticket=await legacyCoordinator.preflight('source',legacy.candidate,legacy.view.saveToken.storageToken),legacyAccepted=await legacyCoordinator.commit('source',{ ticketId:ticket.ticketId,command:ticket.command,bundle:{ groups } });
    await legacyCoordinator.acknowledge('source',legacyAccepted.logicalKey,legacyAccepted.outcome.head);
    const legacyState=JSON.parse(legacy.read('.state.json'));
    legacy.write('.state.json',{ ...legacyState,context:{ ...legacyState.context,playerCharacter:{ id:'pc',name:'Player',condition:'healthy',goals:'Retain characterization' },characterProfileData:{ name:'Player',hp:{ current:10,max:10 },mp:4 },currentPlaceId:'inn',currentFeature:'gate',inventoryItems:[{ id:'coin',name:'Coin',qty:2,notes:'Retain notes' }],worldDay:1 },onStageNpcIds:[] });
    legacy.write('.npcs.json',[{ id:'keeper',name:'Keeper',condition:'healthy',goals:'Retain process' }]);
    legacy.write('.locations.json',[{ id:'inn',name:'Inn',description:'Retain place description' }]);
    legacy.write('.mod-enemies-instances.json',[{ id:'wolf',displayName:'Wolf',templateId:'wolf-template',currentHp:10,maxHp:10,currentBarrier:3,maxBarrier:3,conditions:[],encounterId:'legacy-encounter' }]);
    const options={ dataRoot,artifactRoot,campaign:'source',descriptorRoots:[path.resolve('public/bundled-mods')] };
    captureSnapshot({ ...options,artifactKey:'initial' });
    const catalog=createStorageCatalog(dataRoot),locator=catalog.classifyLegacy('source'),shadowFile=path.join(workspace,'shadow.sqlite');
    const shadowDb=openLiveCampaignDb({ file:shadowFile,mode:'create-candidate' }); cleanup.push(()=>{ if(shadowDb.open) shadowDb.close(); });
    const initialSnapshot=path.join(artifactRoot,'initial/snapshot'),initial=importCanonicalSnapshot({ db:shadowDb,snapshot:initialSnapshot,incarnation:locator.incarnation });
    const shadow=new ShadowRepository(shadowDb,initial.campaign),source=readShadowSource(options);
    shadow.observe(source,'initial-typed-import'); expect(shadow.verify({ snapshot:initialSnapshot,remainders:initial.remainders,source }).ready).toBe(true);
    const lease=acquireLease(dataRoot,'application-server'); cleanup.push(()=>lease.release());
    const freeze=createCampaignFreeze({ dataRoot }); cleanup.push(registerCampaignFreeze(directory,freeze));
    freeze.register('source','renderer-one'); freeze.register('source','renderer-two');
    const frozen=freeze.prepare('source');
    expect(()=>writeJson(path.join(directory,'source.state.json'),legacyState)).toThrow('campaign-draining');
    for(const session of ['renderer-one','renderer-two']) freeze.acknowledge('source',{ session,token:frozen.token,drained:true });
    await freeze.seal('source',{ token:frozen.token,verifyResolved:()=>{} });
    const captured=captureFinalLiveSource({ options:{ ...options,artifactKey:'final' },lifetimeLease:lease,freeze,freezeToken:frozen.token,readHead:()=>source.head,readBacklog:()=>shadow.observe(readShadowSource(options),'independent-source-check') });
    expect(captured.manifest.policy).toBe('host-frozen.v1');
    expect(()=>captureSnapshot({ ...options,artifactKey:'offline-under-server' })).toThrow('lease-busy');
    const snapshot=path.join(artifactRoot,'final/snapshot'),candidateFile=path.join(workspace,'final.sqlite');
    let db=openLiveCampaignDb({ file:candidateFile,mode:'create-candidate' }); cleanup.push(()=>{ if(db?.open) db.close(); });
    const imported=importCanonicalSnapshot({ db,snapshot,incarnation:locator.incarnation }),verification=verifyCanonicalSnapshot({ db,snapshot,remainders:imported.remainders });
    expect(verification).toMatchObject({ status:'verified',blockers:0 });
    let control=new AuthorityRepository(db,imported.campaign);
    liveTransaction(db,()=>{ control.transition('verify',{ sourceDigest:captured.manifest.digest,proofDigest:verification.semanticDigest }); control.transition('prepare-cutover',{ sourceDigest:captured.manifest.digest }); });
    const binding=Object.fromEntries(['campaignId','adoptionDigest','incarnation','generation','nonce'].map(key=>[key,new CampaignRepository(db).binding()[key]])); db.close();
    catalog.replace(catalog.read().version,entries=>entries.map(entry=>({ ...entry,...binding,rootKey:'rehearsal-root',phase:'adopting' })));
    const root=path.join(dataRoot,'live-campaigns/rehearsal-root'),generationRoot=path.join(root,'generations',binding.generation); fs.mkdirSync(generationRoot,{ recursive:true });
    const liveFile=path.join(generationRoot,'campaign.sqlite'); fs.renameSync(candidateFile,liveFile);
    fs.mkdirSync(path.join(generationRoot,'legacy')); fs.writeFileSync(path.join(generationRoot,'legacy/remainders.json'),canonical(imported.remainders));
    fs.mkdirSync(path.join(generationRoot,'evidence')); fs.cpSync(snapshot,path.join(generationRoot,'evidence/final'),{ recursive:true,errorOnExist:true });
    fs.writeFileSync(path.join(root,'campaign.json'),canonical({ format:'live-campaign-v1',...binding }));
    catalog.replace(catalog.read().version,entries=>entries.map(entry=>({ ...entry,phase:'ready' })));
    const authority=createAuthorityRouter({ dataRoot,guardWrite:id=>freeze.assertWrite(id),recoveryFence:(id,token)=>freeze.assertFrozen(id,token),sourceOptions:options }); cleanup.push(()=>authority.close());
    cleanup.push(registerCoreAuthority(directory,authority));
    expect(authority.resolve('source').selection).toBe('legacy');
    expect(()=>authority.readStory('source')).toThrow('candidate-authority-unavailable');
    async function simulateRestoredFirstWrite(layout,proof) {
        const file=path.join(layout.dataRoot,'live-campaigns/rehearsal-root/generations',binding.generation,'campaign.sqlite'),restoredLease=acquireLease(layout.dataRoot,'application-server');
        publishWholeCoreReadiness({ generationRoot:path.dirname(file),binding,sourceDigest:captured.manifest.digest,preProof,cutoverProof:proof,assertCurrent:()=>assertOwnedLease(restoredLease,layout.dataRoot,'application-server') });
        const runtime=createAuthorityRouter({ dataRoot:layout.dataRoot,sourceOptions:{ assetRoots:layout.assetRoots } });
        try {
            const state=runtime.projection('source').state;
            expect(runtime.resolve('source').firstWrite).toBe(false);
            await runtime.saveState('source',{ requestId:randomUUID(),state:{ ...state,messages:[...state.messages,{ id:'isolated-user',role:'user',content:'Act from the restored artifact.',timestamp:3 },{ id:'isolated-assistant',role:'assistant',content:'',timestamp:4 }] } },runtime.stateToken('source'));
            const begun=await runtime.transitionDraft('source',{ action:'begin',transitionId:randomUUID(),kind:'initial',profileId:'constrained-local-v1',sourceMessageId:'isolated-user',assistantMessageId:'isolated-assistant',archivedUserText:'Act from the restored artifact.' },binding);
            expect(runtime.resolve('source')).toMatchObject({ firstWrite:true,stage:'retired' });
            const text='  First restored SQL acceptance 雪.\n',finished=await runtime.transitionDraft('source',{ action:'finish',transitionId:randomUUID(),setId:begun.document.activeSetId,attemptId:begun.attempt.id,status:'completed',text,expectedVersion:begun.version },binding);
            const candidate=canonicalAcceptanceCandidate(finished.document.sets.find(row=>row.id===finished.document.activeSetId),text),storage=Object.fromEntries(['campaignId','incarnation','generation','nonce'].map(key=>[key,binding[key]]));
            const coordinator=createAcceptanceCoordinator({ directory:path.join(layout.dataRoot,'campaigns'),authorityDirectory:path.join(layout.dataRoot,'authority'),authorityRouter:runtime });
            const prepared=await coordinator.preflight('source',candidate,storage),accepted=await coordinator.commit('source',{ ticketId:prepared.ticketId,command:prepared.command,bundle:{ groups,contextPatch:{ characterProfileData:{ ...prepared.state.context.characterProfileData,hp:{ current:9,max:10 } } } } });
            await coordinator.acknowledge('source',accepted.logicalKey,accepted.outcome.head);
            runtime.close();
            expect(runtime.readStory('source').rows.at(-1)).toMatchObject({ text,hash:candidate.hash });
            expect(runtime.projection('source').state.context.characterProfileData.hp).toEqual({ current:9,max:10 });
            expect(await coordinator.preflight('source',candidate,{ nonce:'stale' })).toMatchObject({ status:'duplicate',outcome:accepted.outcome });
            const exported=await runtime.exportStory('source'); expect(fs.readFileSync(exported.file,'utf8')).toContain(text);
            runtime.close();
            const inspected=openLiveCampaignDb({ file,mode:'open-live',binding });
            try {
                expect(inspected.prepare('SELECT sum(first_write) n FROM domain_authority').get().n).toBe(6);
                expect(()=>liveTransaction(inspected,()=>new AuthorityRepository(inspected,imported.campaign).transition('rollback',{ nextEpoch:3,sourceDigest:captured.manifest.digest }))).toThrow('rollback-prohibited');
            } finally { inspected.close(); }
            expect(fs.existsSync(path.join(layout.dataRoot,'campaigns/source.state.json'))).toBe(false);
            expect(fs.existsSync(path.join(layout.dataRoot,'campaigns/source.acceptance.json'))).toBe(false);
        } finally { runtime.close(); restoredLease.release(); }
    }
    async function drill(label) {
        const backup=path.join(workspace,label),artifact=await authority.backupGeneration('source',{ destination:backup,freezeToken:frozen.token });
        authority.close(); if(db?.open) db.close(); shadowDb.close();
        const isolated=fs.mkdtempSync(path.join(os.tmpdir(),'phase4-rehearsal-proof-')); roots.push(isolated);
        const detachedBackup=path.join(isolated,'artifact'); fs.cpSync(backup,detachedBackup,{ recursive:true,errorOnExist:true });
        const originalPaths=[dataRoot,artifactRoot,shadowFile,backup];
        for(const original of originalPaths) {
            if(!path.resolve(original).startsWith(path.resolve(workspace)+path.sep)) throw new Error('unsafe-rehearsal-relocation');
            fs.renameSync(original,original+'.unavailable');
        }
        try {
            const proof=isolatedRestoreLiveBackup({ backup:detachedBackup,restoreRoot:path.join(isolated,'restore'),unavailableRoots:originalPaths,forbiddenRoots:[workspace,process.cwd()] });
            expect(proof.artifactDigest).toBe(artifact.artifactDigest);
            if(label==='cutover') {
                const layout=stageIsolatedBackupRuntime({ backup:detachedBackup,dataRoot:path.join(isolated,'runtime'),unavailableRoots:originalPaths,forbiddenRoots:[workspace,process.cwd()] });
                const inspected=openLiveCampaignDb({ file:path.join(layout.dataRoot,'live-campaigns/rehearsal-root/generations',binding.generation,'campaign.sqlite'),mode:'inspect-readonly',binding });
                try { expect(inspected.prepare('SELECT sum(first_write) n FROM domain_authority').get().n).toBe(0); } finally { inspected.close(); }
                await simulateRestoredFirstWrite(layout,proof);
            }
            return proof;
        } finally { for(const original of originalPaths.reverse()) fs.renameSync(original+'.unavailable',original); }
    }
    const preProof=await drill('pre-cutover'); expect(preProof.status).toBe('verified');
    db=openLiveCampaignDb({ file:liveFile,mode:'open-live',binding }); control=new AuthorityRepository(db,imported.campaign);
    liveTransaction(db,()=>control.transition('commit-cutover',{ sourceDigest:captured.manifest.digest,nextEpoch:2 }));
    expect(control.rows().every(row=>row.first_write===0 && row.epoch===2)).toBe(true);
    db.close();
    const cutoverProof=await drill('cutover');
    publishWholeCoreReadiness({ generationRoot:path.dirname(liveFile),binding,sourceDigest:captured.manifest.digest,preProof,cutoverProof,assertCurrent:()=>freeze.assertFrozen('source',frozen.token) });
    const opened=freeze.releaseReady('source',{ token:frozen.token,assertReady:()=>authority.assertQuiescent('source') });
    const scope={ campaign:'source',session:'renderer-one',epoch:opened.epoch,category:'save' },run=action=>freeze.withRequest(scope,action);
    const state=authority.projection('source').state;
    await run(()=>authority.saveState('source',{ requestId:randomUUID(),state:{ ...state,messages:[...state.messages,{ id:'next-user',role:'user',content:'Open the door.',timestamp:3 },{ id:'next-assistant',role:'assistant',content:'',timestamp:4 }] } },authority.stateToken('source')));
    expect(authority.resolve('source').firstWrite).toBe(false);
    const begun=await run(()=>authority.transitionDraft('source',{ action:'begin',transitionId:randomUUID(),kind:'initial',profileId:'constrained-local-v1',sourceMessageId:'next-user',assistantMessageId:'next-assistant',archivedUserText:'Open the door.' },binding));
    expect(authority.resolve('source')).toMatchObject({ firstWrite:true,stage:'retired' });
    const text='  Exact new SQL Story 雪.\n',finished=await run(()=>authority.transitionDraft('source',{ action:'finish',transitionId:randomUUID(),setId:begun.document.activeSetId,attemptId:begun.attempt.id,status:'completed',text,expectedVersion:begun.version },binding));
    const set=finished.document.sets.find(row=>row.id===finished.document.activeSetId),candidate=canonicalAcceptanceCandidate(set,text),storage=Object.fromEntries(['campaignId','incarnation','generation','nonce'].map(key=>[key,binding[key]]));
    const coordinator=createAcceptanceCoordinator({ directory,authorityDirectory:path.join(dataRoot,'authority'),authorityRouter:authority,modTargets:()=>({ 'mod.enemies.instances':'.mod-enemies-instances.json' }) });
    const prepared=await run(()=>coordinator.preflight('source',candidate,storage));
    const bundle={ groups,npcs:prepared.npcs.map(row=>({ ...row,condition:'wounded' })),contextPatch:{ characterProfileData:{ ...prepared.state.context.characterProfileData,hp:{ current:8,max:10 } },inventoryItems:prepared.state.context.inventoryItems.map(row=>({ ...row,qty:1 })),currentFeature:'door' },modTables:{ 'mod.enemies.instances':authority.readFamily('source','mod-enemies-instances').map(row=>({ ...row,currentHp:7,currentBarrier:0 })) } };
    const accepted=await run(()=>coordinator.commit('source',{ ticketId:prepared.ticketId,command:prepared.command,bundle }));
    await run(()=>coordinator.acknowledge('source',accepted.logicalKey,accepted.outcome.head));
    authority.close();
    expect(authority.readStory('source').rows.map(row=>row.text)).toEqual(['  Original accepted Story 雪.\n',text]);
    expect(authority.projection('source').state.context).toMatchObject({ characterProfileData:{ hp:{ current:8,max:10 },mp:4 },inventoryItems:[{ id:'coin',qty:1,notes:'Retain notes' }],currentFeature:'door' });
    expect(authority.readFamily('source','npcs')[0]).toMatchObject({ condition:'wounded',goals:'Retain process' });
    expect(authority.readFamily('source','mod-enemies-instances')[0]).toMatchObject({ currentHp:7,currentBarrier:0,encounterId:'legacy-encounter' });
    expect(await run(()=>coordinator.preflight('source',legacy.candidate,'stale-token'))).toMatchObject({ status:'duplicate',outcome:legacyAccepted.outcome });
    expect(await run(()=>coordinator.commit('source',{ ticketId:prepared.ticketId,command:prepared.command,bundle }))).toMatchObject({ status:'duplicate',outcome:accepted.outcome });
    const exported=await run(()=>authority.exportStory('source')); expect(fs.readFileSync(exported.file,'utf8')).toContain(text); expect(exported.scenes).toBe(2);
    expect(fs.statSync(exported.file).mode & 0o222).toBe(0);
    const openedFiles=[],app=express();
    app.use('/api/campaigns/:id',campaignFreezeRequestScope(freeze));
    app.use(createCanonicalAuthorityRoutes(authority,{ openExport:(file,callback)=>{ openedFiles.push(file); callback(null); } }));
    const openResponse=await request(app).get('/api/campaigns/source/archive/open').set('X-Campaign-Session',scope.session).set('X-Campaign-Writer-Epoch',String(scope.epoch));
    expect(openResponse.status).toBe(200); expect(openResponse.body.source.owner).toBe('sqlite.canonical'); expect(openedFiles).toEqual([exported.file]);
    const download=await request(app).get('/api/campaigns/source/archive/export').set('X-Campaign-Session',scope.session).set('X-Campaign-Writer-Epoch',String(scope.epoch));
    expect(download.status).toBe(200); expect(download.headers['content-disposition']).toContain('Story.md');
    expect(download.text ?? download.body.toString('utf8')).toContain(text);
    authority.close(); db=openLiveCampaignDb({ file:liveFile,mode:'open-live',binding }); control=new AuthorityRepository(db,imported.campaign);
    expect(()=>liveTransaction(db,()=>control.transition('rollback',{ sourceDigest:captured.manifest.digest,nextEpoch:3 }))).toThrow('rollback-prohibited');
    expect(control.rows().every(row=>row.first_write===1)).toBe(true); db.close();
    const finalSource=discover(options); expect(digest([finalSource.sources,finalSource.objects])).toBe(captured.manifest.hostFence.fingerprint);
    expect(storyHash(authority.readStory('source').rows.at(-1).text)).toBe(candidate.hash);
},30000);

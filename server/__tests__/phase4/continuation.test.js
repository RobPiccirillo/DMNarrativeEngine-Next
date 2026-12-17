import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import express from 'express';
import request from 'supertest';
import { afterEach,it,expect } from 'vitest';
import { acquireLease,inspectLease,recoverLease } from '../../lib/dataDirectoryLease.js';
import { createAuthorityRouter } from '../../services/canonicalAuthority/router.js';
import { createCampaignFreeze } from '../../services/canonicalAuthority/campaignFreeze.js';
import { createEmptyCampaignLifecycle } from '../../services/canonicalAuthority/emptyCampaign.js';
import { createContinuationImport } from '../../services/canonicalAuthority/continuationImport.js';
import { createCanonicalContinuationRoutes } from '../../routes/canonicalContinuation.js';
import { createStorageCatalog } from '../../services/canonicalAdoption/storageCatalog.js';
import { canonical,hash } from '../../repositories/live/value.js';
import { inspectRecoveryState } from '../../repositories/live/BackupRepository.js';
import { createLiveBackupCatalog } from '../../services/canonicalAuthority/backupCatalog.js';
import { createCanonicalCampaignCopy } from '../../repositories/live/CampaignCopyRepository.js';
import { openLiveCampaignDb } from '../../db/liveCampaignDb.js';
import { getStableIdCampaign } from '@narrative/engine/contracts/identity';
import { createAcceptanceCoordinator } from '../../services/acceptanceCoordinator.js';
import { canonicalAcceptanceCandidate } from '@narrative/engine/contracts/canonicalDraftLifecycle';
import { createGenerationRestore } from '../../services/canonicalAuthority/generationRestore.js';
import { createCanonicalRestoreRoutes } from '../../routes/canonicalRestore.js';
import { createCanonicalPortableRoutes } from '../../routes/canonicalPortable.js';
import { campaignFreezeRequestScope } from '../../routes/campaignFreeze.js';

const fixtures=[];
afterEach(()=>{ for(const f of fixtures.splice(0)) {
    f.authority.close(); f.lease.release();
    function cleanProofs(directory) {
        if(!fs.existsSync(directory)) return;
        for(const row of fs.readdirSync(directory,{ withFileTypes:true })) {
            const file=path.join(directory,row.name);
            if(row.isSymbolicLink()) throw new Error('unsafe-test-symlink');
            if(row.isDirectory()) cleanProofs(file);
            else if(row.name==='operation.json') {
                const record=JSON.parse(fs.readFileSync(file,'utf8'));
                for(const workspace of [record.proofWorkspace,record.preWorkspace,record.restoreWorkspace].filter(Boolean)) {
                    if(path.dirname(workspace)!==path.resolve(os.tmpdir()) || !path.basename(workspace).startsWith('phase4-isolated-proof-')) throw new Error('unsafe-proof-cleanup');
                    fs.rmSync(workspace,{ recursive:true,force:true });
                }
            }
        }
    }
    cleanProofs(path.join(f.root,'authority'));
    if(path.dirname(f.root)!==path.resolve(os.tmpdir()) || !path.basename(f.root).startsWith('phase4-continuation-')) throw new Error('unsafe-test-cleanup');
    fs.rmSync(f.root,{ recursive:true,force:true });
} });
function fixture(boundary=()=>{}) {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'phase4-continuation-')),lease=acquireLease(root,'application-server'),freeze=createCampaignFreeze({ dataRoot:root });
    const authority=createAuthorityRouter({ dataRoot:root,guardWrite:id=>freeze.assertWrite(id),admissionFence:id=>freeze.openFence(id),recoveryFence:(id,token)=>freeze.assertFrozen(id,token) });
    const lifecycle=createContinuationImport({ dataRoot:root,lifetimeLease:lease,authority,enabled:true,boundary });
    const restoration=createGenerationRestore({ dataRoot:root,lifetimeLease:lease,authority,freeze,boundary });
    const app=express(); app.use(express.json({ limit:'64mb' })); app.use(createCanonicalContinuationRoutes(lifecycle)); app.use(createCanonicalRestoreRoutes({ authority,lifecycle:restoration }));
    app.use('/api/campaigns/:id',campaignFreezeRequestScope(freeze)); app.use(createCanonicalPortableRoutes({ dataRoot:root,authority,lifecycle,enabled:true }));
    const f={ root,lease,freeze,authority,lifecycle,restoration,app }; fixtures.push(f); return f;
}
for(const point of [null,'continuation-intent','continuation-sql-committed','continuation-published']) it(`imports continuation preserving identity/outcomes/latch and resumes after ${point ?? 'lost acknowledgement'}`,async()=>{
    const source=fixture();
    await createEmptyCampaignLifecycle({ dataRoot:source.root,lifetimeLease:source.lease,authority:source.authority,freeze:source.freeze,enabled:true }).initialize('subject',{ requestId:randomUUID(),name:'Continuation source' });
    source.freeze.register('subject','renderer');
    const work=(category,fn)=>source.freeze.withRequest({ campaign:'subject',session:'renderer',epoch:source.freeze.read('subject').epoch,category },fn);
    const command={ requestId:randomUUID(),family:'npcs',value:[{ id:'npc',name:'Exact NPC' }] },oldToken=source.authority.stateToken('subject');
    const original=await work('save',()=>source.authority.saveCollection('subject',command,oldToken));
    if(!point) {
        const assetRoot=path.join(source.root,'campaigns/subject/scene-images'); fs.mkdirSync(assetRoot,{ recursive:true }); fs.writeFileSync(path.join(assetRoot,'preserved.png'),'synthetic-image-bytes');
        const state=source.authority.hydrate('subject').state;
        await work('save',()=>source.authority.saveState('subject',{ requestId:randomUUID(),state:{ ...state,context:{ ...state.context,sceneImage:'/assets/campaigns/subject/scene-images/preserved.png' } } },source.authority.stateToken('subject')));
    }
    if(!point) {
        const state=source.authority.hydrate('subject').state;
        await work('save',()=>source.authority.saveState('subject',{ requestId:randomUUID(),state:{ ...state,messages:[{ id:'u',role:'user',content:'Wait.' },{ id:'a',role:'assistant',content:'' }] } },source.authority.stateToken('subject')));
        const begun=await work('save',()=>source.authority.transitionDraft('subject',{ action:'begin',transitionId:randomUUID(),kind:'initial',sourceMessageId:'u',assistantMessageId:'a',archivedUserText:'Wait.',profileId:'constrained-local-v1' },source.authority.resolve('subject').storage));
        const text='  Exact copied Story.\n',finished=await work('save',()=>source.authority.transitionDraft('subject',{ action:'finish',transitionId:randomUUID(),setId:begun.document.activeSetId,attemptId:begun.attempt.id,status:'completed',text,expectedVersion:begun.version },source.authority.resolve('subject').storage));
        const set=finished.document.sets.find(row=>row.id===finished.document.activeSetId),candidate=canonicalAcceptanceCandidate(set,text),binding=source.authority.resolve('subject').storage;
        const coordinator=createAcceptanceCoordinator({ directory:path.join(source.root,'campaigns'),authorityRouter:source.authority });
        const ticket=await work('save',()=>coordinator.preflight('subject',candidate,Object.fromEntries(['campaignId','incarnation','generation','nonce'].map(key=>[key,binding[key]]))));
        const accepted=await work('save',()=>coordinator.commit('subject',{ ticketId:ticket.ticketId,command:ticket.command,bundle:{ groups:['stakes','prologue','pressure','location','agency','repression','bookkeeping','travel','compute'] } }));
        await work('save',()=>coordinator.acknowledge('subject',accepted.logicalKey,accepted.outcome.head));
    }
    if(!point) {
        for(const operation of [{ type:'SetNarratorProfile',text:'Exact imported narrator voice.',classification:'narrator-guidance',confirmedNonFictional:true },{ type:'AddTemporaryDirection',text:'Temporary source guidance.',scope:'session',classification:'narrator-guidance',confirmedNonFictional:true }]) {
            const view=source.authority.readNarrator('subject');
            await work('save',()=>source.authority.commandNarrator('subject',{ requestId:randomUUID(),expectedContentVersion:view.snapshot.contentVersion,expectedScopeVersion:view.snapshot.scopeVersion,operation },view.source.storage));
        }
    }
    const backup=await work('backup',()=>source.authority.backupCurrent('subject',{ label:'Portable continuation' }));
    const sourceEntry=createStorageCatalog(source.root).inspect('subject'),sourceState=inspectRecoveryState(sourceEntry.dbFile);
    const backupPath=createLiveBackupCatalog({ dataRoot:source.root }).restoreSource(sourceEntry.binding,backup.timestamp).directory;
    expect(backupPath).toBeTruthy();
    if(!point) {
        const copy=createCanonicalCampaignCopy({ sourceFile:path.join(backupPath,'campaign.sqlite'),destination:path.join(source.root,'copy.sqlite'),incarnation:randomUUID(),generation:randomUUID(),nonce:randomUUID(),requestId:randomUUID(),assertCurrent:()=>{} });
        expect(copy.binding.campaignId).not.toBe(sourceState.campaign);
        const inspected=openLiveCampaignDb({ file:path.join(source.root,'copy.sqlite'),mode:'inspect-readonly' });
        try {
            expect(inspected.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
            const entity=inspected.prepare('SELECT id,name FROM entities').get(); expect(entity.name).toBe('Exact NPC'); expect(getStableIdCampaign(entity.id)).toBe(copy.binding.campaignId);
            expect(inspected.prepare('SELECT text FROM turn_revisions').get().text).toBe('  Exact copied Story.\n');
            for(const table of ['turns','draft_sets','draft_revisions']) expect(inspected.prepare(`SELECT id FROM ${table}`).all().every(row=>getStableIdCampaign(row.id)===copy.binding.campaignId)).toBe(true);
            expect(inspected.prepare('SELECT command_id FROM command_outcomes').all().every(row=>getStableIdCampaign(row.command_id)===copy.binding.campaignId)).toBe(true);
            expect(copy.manifest.idMap.some(([old,current])=>old===sourceState.campaign && current===copy.binding.campaignId)).toBe(true);
        } finally { inspected.close(); }
    }
    let stopped=false; const target=fixture(stage=>{ if(stage===point && !stopped) { stopped=true; throw new Error('continuation-interrupted'); } });
    const body={ requestId:randomUUID(),backup:backupPath },sourceHash=hash(fs.readFileSync(sourceEntry.dbFile));
    if(!point) try { await target.lifecycle.importContinuation('subject',body); } catch(error) { expect.fail(error.detail ?? error.stack); }
    let response=await request(target.app).post('/api/campaigns/subject/authority/continuation').send(body);
    if(point) { expect(response.body).toEqual({ code:'continuation-interrupted' }); response=await request(target.app).post('/api/campaigns/subject/authority/continuation/resume').send(body); }
    expect(response.status,JSON.stringify(response.body)).toBe(200); expect(response.body.stage).toBe('ready');
    const selected=target.authority.resolve('subject');
    expect(selected.storage.campaignId).toBe(sourceState.campaign); expect(selected.firstWrite).toBe(true);
    expect(selected.storage.nonce).not.toBe(sourceEntry.binding.nonce); expect(selected.storage.generation).not.toBe(sourceEntry.binding.generation);
    expect(target.authority.readFamily('subject','npcs')).toEqual(source.authority.readFamily('subject','npcs'));
    if(!point) {
        const narrator=target.authority.readNarrator('subject');
        expect(narrator.snapshot).toMatchObject({ profile:null,directions:[] });
        expect(narrator.importPreview.text).toBe('Exact imported narrator voice.');
    }
    expect(hash(fs.readFileSync(sourceEntry.dbFile))).toBe(sourceHash);
    expect((await request(target.app).post('/api/campaigns/subject/authority/continuation').send(body)).body).toEqual(response.body);
    target.freeze.register('subject','renderer');
    const user=fn=>target.freeze.withRequest({ campaign:'subject',session:'renderer',epoch:target.freeze.read('subject').epoch,category:'save' },fn);
    expect(canonical((await user(()=>target.authority.saveCollection('subject',command,oldToken))).value)).toBe(canonical(original.value));
    await expect(user(()=>target.authority.saveCollection('subject',{ ...command,requestId:randomUUID() },oldToken))).rejects.toThrow();
    expect((await request(target.app).post('/api/campaigns/subject/authority/continuation').send({ ...body,requestId:randomUUID() })).body.code).toBe('conflicting-active-continuation');
    if(!point) {
        const copyRequest={ requestId:randomUUID(),backup:backupPath };
        try { await target.lifecycle.importCopy('duplicate',copyRequest); } catch(error) { expect.fail(error.detail ?? error.stack); }
        const copied=await request(target.app).post('/api/campaigns/duplicate/authority/copy').send(copyRequest);
        expect(copied.status,JSON.stringify(copied.body)).toBe(200);
        const copyStorage=target.authority.resolve('duplicate').storage;
        expect(copyStorage.campaignId).not.toBe(sourceState.campaign);
        expect(target.authority.readStory('duplicate',{ limit:25 }).rows[0].text).toBe('  Exact copied Story.\n');
        expect(target.authority.readFamily('duplicate','npcs')[0].name).toBe('Exact NPC');
        expect(target.authority.readNarrator('duplicate').snapshot).toMatchObject({ profile:null,directions:[] });
        expect(target.authority.readAsset('duplicate','/assets/campaigns/subject/scene-images/preserved.png',{ generation:copyStorage.generation,nonce:copyStorage.nonce }).bytes.toString()).toBe('synthetic-image-bytes');
        const before=target.authority.resolve('subject'),rootKey=createStorageCatalog(target.root).inspect('subject').binding.rootKey;
        await user(()=>target.authority.saveCollection('subject',{ requestId:randomUUID(),family:'metadata',value:{ ...target.authority.readFamily('subject','metadata'),name:'Display renamed' } },target.authority.stateToken('subject')));
        expect(target.authority.resolve('subject').storage).toEqual(before.storage);
        const frozen=target.freeze.prepare('subject'); target.freeze.acknowledge('subject',{ session:'renderer',token:frozen.token,drained:true });
        const rename={ requestId:randomUUID(),storage:before.storage,freezeToken:frozen.token,newStorageKey:'renamed' };
        const renamed=await request(target.app).post('/api/campaigns/subject/authority/rename').send(rename);
        expect(renamed.status,JSON.stringify(renamed.body)).toBe(200);
        expect(target.authority.resolve('renamed').storage.campaignId).toBe(before.storage.campaignId);
        expect(target.authority.resolve('renamed').storage.incarnation).toBe(before.storage.incarnation);
        expect(createStorageCatalog(target.root).inspect('renamed').binding.rootKey).toBe(rootKey);
        expect(target.authority.resolve('renamed').storage.nonce).not.toBe(before.storage.nonce);
        expect(()=>target.authority.resolve('subject')).toThrow('campaign-lifecycle-closed');
        expect(target.authority.readFamily('renamed','metadata')).toMatchObject({ id:'renamed',name:'Display renamed' });
        expect((await request(target.app).post('/api/campaigns/subject/authority/rename').send(rename)).body).toEqual(renamed.body);
        const renamedStorage=target.authority.resolve('renamed').storage;
        expect(target.authority.readAsset('renamed','/assets/campaigns/subject/scene-images/preserved.png',{ generation:renamedStorage.generation,nonce:renamedStorage.nonce }).bytes.toString()).toBe('synthetic-image-bytes');
        target.freeze.register('renamed','renderer');
        const exported=await request(target.app).get('/api/campaigns/renamed/export').set('X-Campaign-Session','renderer').set('X-Campaign-Writer-Epoch',String(target.freeze.read('renamed').epoch));
        expect(exported.status,JSON.stringify(exported.body)).toBe(200); expect(exported.body.format).toBe('phase4-portable-campaign-v1');
        expect((await request(target.app).post('/api/campaigns/import').send(exported.body)).body.code).toBe('explicit-portable-import-mode-required');
        const imported=await request(target.app).post('/api/campaigns/import').send({ format:'phase4-portable-import-v1',bundle:exported.body,requestId:randomUUID(),storageKey:'portablecopy',mode:'copy' });
        expect(imported.status,JSON.stringify(imported.body)).toBe(200);
        const portableStorage=target.authority.resolve('portablecopy').storage;
        expect(portableStorage.campaignId).not.toBe(renamedStorage.campaignId);
        expect(target.authority.readAsset('portablecopy','/assets/campaigns/subject/scene-images/preserved.png',{ generation:portableStorage.generation,nonce:portableStorage.nonce }).bytes.toString()).toBe('synthetic-image-bytes');
    }
},60000);

for(const [mode,killAt] of [['continuation','continuation-sql-committed'],['continuation','continuation-published'],['copy','continuation-install-copy'],['copy','continuation-readiness'],['copy','continuation-published']]) it(`recovers ${mode} after native process death at ${killAt} with its original operation identity`,async()=>{
    const source=fixture();
    await createEmptyCampaignLifecycle({ dataRoot:source.root,lifetimeLease:source.lease,authority:source.authority,freeze:source.freeze,enabled:true }).initialize('subject',{ requestId:randomUUID(),name:'Native portable fixture' });
    source.freeze.register('subject','renderer');
    const backup=await source.freeze.withRequest({ campaign:'subject',session:'renderer',epoch:source.freeze.read('subject').epoch,category:'backup' },()=>source.authority.backupCurrent('subject'));
    const sourceEntry=createStorageCatalog(source.root).inspect('subject'),artifact=createLiveBackupCatalog({ dataRoot:source.root }).restoreSource(sourceEntry.binding,backup.timestamp).directory;
    const target=fixture(); target.authority.close(); target.lease.release();
    const requestId=randomUUID(),job=path.join(source.root,'child-job.json'),run=point=>{
        fs.writeFileSync(job,JSON.stringify({ root:target.root,allowedParent:os.tmpdir(),requestId,backup:artifact,mode,killAt:point }));
        return spawnSync(process.execPath,[path.resolve('server/__tests__/phase4/continuationCrashChild.mjs'),job],{ encoding:'utf8',timeout:60000,windowsHide:true });
    };
    const stopped=run(killAt); expect(stopped.status,stopped.stderr).toBe(71);
    const operationFile=path.join(target.root,'authority/continuation-operations/subject',requestId,'operation.json'),operation=JSON.parse(fs.readFileSync(operationFile,'utf8'));
    for(const [directory,name] of [[target.root,'.data-directory.lease'],[path.join(target.root,'authority/campaign-lifecycle/subject'),'.operation.lease']]) {
        const lease=inspectLease(directory,name); expect(lease).not.toBeNull(); recoverLease(directory,lease.token,true,name);
    }
    const resumed=run(); expect(resumed.status,resumed.stderr).toBe(0);
    const result=JSON.parse(resumed.stdout); expect(result.stage).toBe('ready'); expect(result.messages).toBe(0);
    expect(result.storage.generation).toBe(operation.nextBinding.generation);
    if(mode==='continuation') expect(result.storage.campaignId).toBe(sourceEntry.binding.campaignId);
    else { expect(result.storage.campaignId).not.toBe(sourceEntry.binding.campaignId); expect(result.storage.campaignId).toBe(operation.nextBinding.campaignId); }
    const repeated=run(); expect(repeated.status,repeated.stderr).toBe(0); expect(JSON.parse(repeated.stdout)).toEqual(result);
},90000);

for(const point of ['continuation-copy-generation','continuation-install-copy','continuation-generation-backup','continuation-readiness','continuation-published']) it(`resumes canonical copy after ${point} without reallocating a committed identity`,async()=>{
    const source=fixture();
    await createEmptyCampaignLifecycle({ dataRoot:source.root,lifetimeLease:source.lease,authority:source.authority,freeze:source.freeze,enabled:true }).initialize('subject',{ requestId:randomUUID(),name:'Copy interruption' });
    source.freeze.register('subject','renderer');
    const backup=await source.freeze.withRequest({ campaign:'subject',session:'renderer',epoch:source.freeze.read('subject').epoch,category:'backup' },()=>source.authority.backupCurrent('subject'));
    const entry=createStorageCatalog(source.root).inspect('subject'),backupPath=createLiveBackupCatalog({ dataRoot:source.root }).restoreSource(entry.binding,backup.timestamp).directory;
    let interrupted=false;
    const target=fixture(value=>{ if(value===point && !interrupted) { interrupted=true; throw new Error('copy-interruption'); } });
    const body={ requestId:randomUUID(),backup:backupPath };
    await expect(target.lifecycle.importCopy('duplicate',body)).rejects.toThrow('copy-interruption');
    if(point==='continuation-copy-generation') {
        const destination=path.join(target.root,'authority/continuation-operations/duplicate',body.requestId,'copy.sqlite');
        expect(()=>createCanonicalCampaignCopy({ sourceFile:path.join(backupPath,'campaign.sqlite'),destination,incarnation:randomUUID(),generation:randomUUID(),nonce:randomUUID(),requestId:body.requestId,assertCurrent:()=>{ throw new Error('before-copy-commit'); } })).toThrow('before-copy-commit');
        expect(fs.existsSync(destination)).toBe(true);
    }
    const resumed=await target.lifecycle.importCopy('duplicate',body),binding=target.authority.resolve('duplicate').storage;
    expect(resumed.stage).toBe('ready'); expect(binding.campaignId).not.toBe(entry.binding.campaignId);
    expect(await target.lifecycle.importCopy('duplicate',body)).toEqual(resumed);
    target.authority.close(); expect(target.authority.resolve('duplicate').storage).toEqual(binding);
    expect(target.authority.hydrate('duplicate').state.messages).toEqual([]);
},60000);

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { afterEach,it,expect } from 'vitest';
import { acquireLease } from '../../lib/dataDirectoryLease.js';
import { createStorageCatalog } from '../../services/canonicalAdoption/storageCatalog.js';
import { createCampaignFreeze } from '../../services/canonicalAuthority/campaignFreeze.js';
import { createAuthorityRouter } from '../../services/canonicalAuthority/router.js';
import { createEmptyCampaignLifecycle } from '../../services/canonicalAuthority/emptyCampaign.js';
import { createGenerationDelete } from '../../services/canonicalAuthority/generationDelete.js';
import { createCanonicalDeleteRoutes } from '../../routes/canonicalDelete.js';
import { createCanonicalEmptyCampaignRoutes } from '../../routes/canonicalEmptyCampaign.js';
import { createCampaignFreezeRoutes } from '../../routes/campaignFreeze.js';
import { inspectRecoveryState } from '../../repositories/live/BackupRepository.js';
import { registerCoreAuthority,registerCampaignFreeze } from '../../lib/coreAuthorityBoundary.js';
import { writeJson } from '../../lib/fileStore.js';
import { readyLifecycle } from '../fixtures/lifecycleCampaign.js';
import { createAcceptanceCoordinator } from '../../services/acceptanceCoordinator.js';
import { createShadowLifecycle } from '../../services/canonicalAuthority/shadowLifecycle.js';

const roots=[],cleanup=[];
afterEach(()=>{
    for(const close of cleanup.splice(0).reverse()) close();
    for(const root of roots.splice(0)) {
        const proofs=new Set();
        function walk(directory) {
            if(!fs.existsSync(directory)) return;
            for(const entry of fs.readdirSync(directory,{ withFileTypes:true })) {
                if(entry.isSymbolicLink()) throw new Error('unexpected-test-symlink');
                const file=path.join(directory,entry.name);
                if(entry.isDirectory()) walk(file);
                else if(entry.name==='operation.json') {
                    const record=JSON.parse(fs.readFileSync(file,'utf8'));
                    for(const workspace of [record.proofWorkspace,record.cutover?.preProofWorkspace,record.cutover?.cutoverProofWorkspace,...(record.recoveryWorkspaces ?? [])].filter(Boolean)) proofs.add(workspace);
                }
            }
        }
        walk(path.join(root,'authority'));
        for(const workspace of proofs) {
            if(path.dirname(path.resolve(workspace))!==path.resolve(os.tmpdir()) || !path.basename(workspace).startsWith('phase4-isolated-proof-')) throw new Error('unsafe-proof-cleanup');
            fs.rmSync(workspace,{ recursive:true,force:true });
        }
        if(path.dirname(root)!==path.resolve(os.tmpdir()) || !path.basename(root).startsWith('phase4-delete-')) throw new Error('unsafe-test-cleanup');
        fs.rmSync(root,{ recursive:true,force:true });
    }
});
async function fixture({ boundary=()=>{},enabled=true,legacy=false }={}) {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'phase4-delete-')); roots.push(root);
    const directory=path.join(root,'campaigns'); fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory,'other.json'),'{"id":"other","name":"Never converted"}');
    if(legacy) {
        fs.writeFileSync(path.join(directory,'subject.json'),'{"id":"subject","name":"Historical legacy campaign"}');
        for(const family of ['npcs','locations']) fs.writeFileSync(path.join(directory,'subject.'+family+'.json'),'[]');
        const source=await readyLifecycle(directory,'subject','Historical Story preserved by deletion.'),coordinator=createAcceptanceCoordinator({ directory,authorityDirectory:path.join(root,'authority') });
        const ticket=await coordinator.preflight('subject',source.candidate,source.view.saveToken.storageToken),accepted=await coordinator.commit('subject',{ ticketId:ticket.ticketId,command:ticket.command,bundle:{ groups:['stakes','prologue','pressure','location','agency','repression','bookkeeping','travel','compute'] } });
        await coordinator.acknowledge('subject',accepted.logicalKey,accepted.outcome.head);
    }
    let lease=acquireLease(root,'application-server'),freeze=createCampaignFreeze({ dataRoot:root }); cleanup.push(()=>lease.release());
    const open=()=>createAuthorityRouter({ dataRoot:root,guardWrite:id=>freeze.assertWrite(id),recoveryFence:(id,token)=>freeze.assertFrozen(id,token),admissionFence:id=>freeze.openFence(id) });
    let authority=open(); cleanup.push(()=>authority.close());
    const initializationRequestId=randomUUID(),empty=()=>createEmptyCampaignLifecycle({ dataRoot:root,lifetimeLease:lease,authority,freeze,enabled:true });
    if(legacy) {
        const forward=createShadowLifecycle({ dataRoot:root,lifetimeLease:lease,authority,freeze,cutoverEnabled:true }),preview=await forward.preview('subject',{ requestId:initializationRequestId });
        await forward.publish('subject',{ requestId:initializationRequestId,previewDigest:preview.report.digest });
        const frozen=freeze.prepare('subject'); await forward.prepare('subject',{ requestId:initializationRequestId,freezeToken:frozen.token }); await forward.convert('subject',{ requestId:initializationRequestId,freezeToken:frozen.token });
    } else await empty().initialize('subject',{ requestId:initializationRequestId,name:'Delete fixture' });
    const lifecycle=()=>createGenerationDelete({ dataRoot:root,lifetimeLease:lease,authority,freeze,enabled,boundary });
    return { root,directory,initializationRequestId,get lease(){ return lease; },get freeze(){ return freeze; },get authority(){ return authority; },empty,lifecycle,reopen:()=>{ authority.close(); lease.release(); lease=acquireLease(root,'application-server'); freeze=createCampaignFreeze({ dataRoot:root }); authority=open(); cleanup.push(()=>authority.close()); return lifecycle(); } };
}
it('quarantines a complete adopted generation after two renderer drains and retains SQL control/outcomes',async()=>{
    const f=await fixture(),catalog=createStorageCatalog(f.root),before=f.authority.resolve('subject'),entry=catalog.inspect('subject'),legacy=fs.readFileSync(path.join(f.directory,'other.json'));
    for(const session of ['first','second']) f.freeze.register('subject',session);
    const oldEpoch=f.freeze.inspect('subject').epoch,frozen=f.freeze.prepare('subject'),requestId=randomUUID(),app=express(); app.use(express.json()); app.use(createCanonicalDeleteRoutes(f.lifecycle())); app.use(createCampaignFreezeRoutes({ freeze:f.freeze,directory:f.directory,authority:f.authority }));
    f.freeze.acknowledge('subject',{ session:'first',token:frozen.token,drained:true });
    expect((await request(app).post('/api/campaigns/subject/authority/delete').send({ requestId,freezeToken:frozen.token,storage:before.storage })).body.code).toBe('renderer-drain-required');
    expect(catalog.inspect('subject').binding.phase).toBe('ready');
    f.freeze.acknowledge('subject',{ session:'second',token:frozen.token,drained:true });
    const deleted=await request(app).post('/api/campaigns/subject/authority/delete').send({ requestId,freezeToken:frozen.token,storage:before.storage });
    expect(deleted.status,JSON.stringify(deleted.body)).toBe(200); expect(deleted.body).toMatchObject({ stage:'deleted',campaignId:before.storage.campaignId,incarnation:before.storage.incarnation });
    expect(catalog.inspect('subject')).toMatchObject({ status:'closed',binding:{ phase:'deleted',incarnation:before.storage.incarnation } });
    expect(fs.existsSync(path.join(f.root,'live-campaigns',entry.binding.rootKey))).toBe(false);
    const retained=inspectRecoveryState(path.join(f.root,...deleted.body.quarantine.split('/'),'root/generations',entry.binding.generation,'campaign.sqlite'));
    expect(retained.storage.generation).toBe(before.storage.generation); expect(retained.control.every(row=>row.stage==='sqlite' && row.first_write===0)).toBe(true);
    expect(()=>f.authority.hydrate('subject')).toThrow('campaign-lifecycle-closed');
    expect(f.authority.campaignMetadata()).toEqual([]);
    expect(f.freeze.inspect('subject')).toMatchObject({ phase:'open',registeredSessions:[],deletedIncarnation:before.storage.incarnation });
    expect((await request(app).post('/api/campaigns/subject/authority/session').send({ session:'fresh' })).body.code).toBe('campaign-lifecycle-closed');
    expect((await request(app).post('/api/campaigns/subject/authority/work/begin').send({ session:'first',epoch:f.freeze.inspect('subject').epoch,category:'generation' })).body.code).toBe('campaign-lifecycle-closed');
    expect(()=>f.freeze.withRequest({ campaign:'subject',session:'first',epoch:oldEpoch,category:'save' },()=>f.freeze.assertWrite('subject'))).toThrow();
    const releaseAuthority=registerCoreAuthority(f.directory,f.authority),releaseFreeze=registerCampaignFreeze(f.directory,f.freeze);
    try { expect(()=>writeJson(path.join(f.directory,'subject.state.json'),{ context:{},messages:[] })).toThrow('campaign-lifecycle-closed'); }
    finally { releaseAuthority(); releaseFreeze(); }
    expect(fs.readFileSync(path.join(f.directory,'other.json'))).toEqual(legacy); expect(f.authority.resolve('other').adopted).toBe(false);
    expect((await request(app).post('/api/campaigns/subject/authority/delete/resume').send({ requestId,freezeToken:frozen.token })).body).toEqual(deleted.body);
    f.reopen(); expect(()=>f.authority.resolve('subject')).toThrow('campaign-lifecycle-closed');
},30000);

it('recreates the same key only by explicit choice with fresh SQL identity and no old commands or latch attached',async()=>{
    const f=await fixture(); f.freeze.register('subject','renderer');
    const user=action=>f.freeze.withRequest({ campaign:'subject',session:'renderer',epoch:f.freeze.inspect('subject').epoch,category:'save' },action);
    const oldToken=f.authority.stateToken('subject'),command={ requestId:randomUUID(),family:'npcs',value:[{ id:'old-actor',name:'Retained only in quarantine' }] };
    await user(()=>f.authority.saveCollection('subject',command,oldToken));
    const previous=f.authority.resolve('subject'); expect(previous.firstWrite).toBe(true);
    const assets=path.join(f.directory,'subject'); fs.mkdirSync(assets); fs.writeFileSync(path.join(assets,'shared.png'),'shared-asset-bytes');
    const frozen=f.freeze.prepare('subject'); f.freeze.acknowledge('subject',{ session:'renderer',token:frozen.token,drained:true });
    const deletion={ requestId:randomUUID(),freezeToken:frozen.token,storage:previous.storage },deleted=await f.lifecycle().remove('subject',deletion);
    const tombstone=createStorageCatalog(f.root).inspect('subject').binding;
    const app=express(); app.use(express.json()); app.use(createCanonicalEmptyCampaignRoutes(f.empty()));
    expect((await request(app).post('/api/campaigns/subject/authority/new-empty').send({ requestId:randomUUID(),name:'Implicit reuse' })).status).toBe(409);
    const body={ requestId:randomUUID(),name:'Fresh incarnation',deletedIncarnation:previous.storage.incarnation,assetDisposition:'preserve-shared' };
    const created=await request(app).post('/api/campaigns/subject/authority/recreate').send(body);
    expect(created.status,JSON.stringify(created.body)).toBe(200); expect(created.body).toMatchObject({ stage:'ready',recreation:{ incarnation:previous.storage.incarnation,assets:'preserved-shared' } });
    const current=f.authority.resolve('subject');
    for(const field of ['campaignId','incarnation','generation','nonce']) expect(current.storage[field]).not.toBe(previous.storage[field]);
    expect(current).toMatchObject({ initialization:'new-empty',stage:'sqlite',firstWrite:false });
    expect(f.authority.readFamily('subject','npcs')).toEqual([]);
    const catalog=createStorageCatalog(f.root),document=catalog.read(); expect(document.tombstones).toEqual([tombstone]);
    const state=inspectRecoveryState(catalog.inspect('subject').dbFile); expect(state.head.sequence).toBeNull(); expect(state.control.every(row=>row.first_write===0)).toBe(true);
    f.freeze.register('subject','renderer');
    await expect(user(()=>f.authority.saveCollection('subject',command,oldToken))).rejects.toThrow('canonical-state-version-conflict');
    expect(f.authority.readFamily('subject','npcs')).toEqual([]);
    expect((await f.lifecycle().remove('subject',deletion)).stage).toBe('deleted');
    expect(f.authority.resolve('subject').storage).toEqual(current.storage);
    await expect(f.lifecycle().remove('subject',{ ...deletion,storage:current.storage })).rejects.toThrow('delete-operation-identity-conflict');
    await expect(f.empty().initialize('subject',{ requestId:f.initializationRequestId,name:'Delete fixture' })).rejects.toThrow('historical-campaign-initialization');
    expect(f.empty().status('subject',{ requestId:f.initializationRequestId })).toMatchObject({ historicalOnly:true,binding:previous.storage });
    expect(fs.readFileSync(path.join(assets,'shared.png'),'utf8')).toBe('shared-asset-bytes');
    const retained=inspectRecoveryState(path.join(f.root,...deleted.quarantine.split('/'),'root/generations',previous.storage.generation,'campaign.sqlite'));
    expect(retained.control.every(row=>row.first_write===1 && row.stage==='retired')).toBe(true);
    const catalogFile=path.join(f.root,'authority/storage-bindings.json'),bytes=fs.readFileSync(catalogFile);
    expect(()=>catalog.replace(document.version,entries=>[...entries,{ ...entries.find(row=>row.storageKey==='subject') }])).toThrow('invalid-storage-binding');
    expect(fs.readFileSync(catalogFile)).toEqual(bytes);
},30000);

for(const point of ['delete-intent','delete-backup','delete-proof','delete-catalog-fenced','delete-root-sealed','delete-root-quarantined','delete-sources-quarantined','delete-tombstone-published','delete-freeze-released','delete-source-quarantined:subject.json','delete-source-quarantined:subject.locations.json']) it(`recovers deletion after ${point} without reopening or reinitializing the campaign`,async()=>{
    let stop=true;
    const f=await fixture({ legacy:point.startsWith('delete-source-quarantined:'),boundary:stage=>{ if(stop && stage===point) { stop=false; throw new Error('delete-interrupted'); } } });
    const storage=f.authority.resolve('subject').storage,originals=new Map(fs.readdirSync(f.directory).filter(name=>name.startsWith('subject.')).map(name=>[name,fs.readFileSync(path.join(f.directory,name))]));
    for(const session of ['first','second']) f.freeze.register('subject',session);
    const frozen=f.freeze.prepare('subject'),requestId=randomUUID();
    for(const session of ['first','second']) f.freeze.acknowledge('subject',{ session,token:frozen.token,drained:true });
    await expect(f.lifecycle().remove('subject',{ requestId,freezeToken:frozen.token,storage })).rejects.toThrow('delete-interrupted');
    const resumed=f.reopen(); let token=frozen.token;
    if(point!=='delete-freeze-released') {
        await expect(resumed.resume('subject',{ requestId,freezeToken:token,storage })).rejects.toThrow();
        token=f.freeze.resume('subject',{ token,expectedEpoch:frozen.epoch }).token;
        for(const session of ['first','second']) f.freeze.register('subject',session);
        f.freeze.acknowledge('subject',{ session:'first',token,drained:true });
        await expect(resumed.resume('subject',{ requestId,freezeToken:token,storage })).rejects.toThrow('renderer-drain-required');
        f.freeze.acknowledge('subject',{ session:'second',token,drained:true });
    }
    const deleted=await resumed.resume('subject',{ requestId,freezeToken:token,storage });
    expect(deleted).toMatchObject({ stage:'deleted',incarnation:storage.incarnation,campaignId:storage.campaignId });
    expect(()=>f.authority.resolve('subject')).toThrow('campaign-lifecycle-closed');
    expect(resumed.verifyDeleted('subject',{ incarnation:storage.incarnation })).toMatchObject({ incarnation:storage.incarnation,deletionRequestId:requestId });
    for(const [name,bytes] of originals) {
        expect(fs.existsSync(path.join(f.directory,name))).toBe(false);
        expect(fs.readFileSync(path.join(f.root,...deleted.quarantine.split('/'),'legacy',name))).toEqual(bytes);
    }
    expect((await resumed.resume('subject',{ requestId,freezeToken:token,storage })).stage).toBe('deleted');
},30000);

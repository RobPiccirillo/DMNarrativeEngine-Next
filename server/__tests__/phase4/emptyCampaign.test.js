import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { afterEach,it,expect } from 'vitest';
import { acquireLease } from '../../lib/dataDirectoryLease.js';
import { createStorageCatalog } from '../../services/canonicalAdoption/storageCatalog.js';
import { createAuthorityRouter } from '../../services/canonicalAuthority/router.js';
import { createCampaignFreeze } from '../../services/canonicalAuthority/campaignFreeze.js';
import { createEmptyCampaignLifecycle } from '../../services/canonicalAuthority/emptyCampaign.js';
import { createCanonicalEmptyCampaignRoutes } from '../../routes/canonicalEmptyCampaign.js';
import { openLiveCampaignDb } from '../../db/liveCampaignDb.js';
import { createAcceptanceCoordinator } from '../../services/acceptanceCoordinator.js';
import { canonicalAcceptanceCandidate } from '@narrative/engine/contracts/canonicalDraftLifecycle';
import { createGenerationRestore } from '../../services/canonicalAuthority/generationRestore.js';

const roots=[],cleanup=[];
afterEach(()=>{
    for(const close of cleanup.splice(0).reverse()) close();
    for(const root of roots.splice(0)) {
        const restores=path.join(root,'authority/restore-operations');
        if(fs.existsSync(restores)) for(const id of fs.readdirSync(restores)) for(const key of fs.readdirSync(path.join(restores,id))) {
            const file=path.join(restores,id,key,'operation.json'); if(!fs.existsSync(file)) continue;
            const operation=JSON.parse(fs.readFileSync(file,'utf8'));
            for(const workspace of [operation.preWorkspace,operation.restoreWorkspace,...(operation.recoveryWorkspaces ?? [])].filter(Boolean)) {
                if(path.dirname(path.resolve(workspace))!==path.resolve(os.tmpdir()) || !path.basename(workspace).startsWith('phase4-isolated-proof-')) throw new Error('unsafe-proof-cleanup');
                fs.rmSync(workspace,{ recursive:true,force:true });
            }
        }
        const operations=path.join(root,'authority/empty-campaign-operations');
        if(fs.existsSync(operations)) for(const id of fs.readdirSync(operations)) for(const key of fs.readdirSync(path.join(operations,id))) {
            const file=path.join(operations,id,key,'operation.json'); if(!fs.existsSync(file)) continue;
            const operation=JSON.parse(fs.readFileSync(file,'utf8'));
            for(const workspace of [operation.proofWorkspace,...(operation.recoveryWorkspaces ?? [])].filter(Boolean)) {
                if(path.dirname(path.resolve(workspace))!==path.resolve(os.tmpdir()) || !path.basename(workspace).startsWith('phase4-isolated-proof-')) throw new Error('unsafe-proof-cleanup');
                fs.rmSync(workspace,{ recursive:true,force:true });
            }
        }
        if(path.dirname(path.resolve(root))!==path.resolve(os.tmpdir()) || !path.basename(root).startsWith('phase4-new-empty-')) throw new Error('unsafe-test-cleanup');
        fs.rmSync(root,{ recursive:true,force:true });
    }
});
function fixture({ enabled=true,boundary=()=>{} }={}) {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'phase4-new-empty-')); roots.push(root);
    let lease=acquireLease(root,'application-server'); cleanup.push(()=>lease.release());
    let freeze=createCampaignFreeze({ dataRoot:root });
    const open=()=>createAuthorityRouter({ dataRoot:root,guardWrite:id=>freeze.assertWrite(id),recoveryFence:(id,token)=>freeze.assertFrozen(id,token),admissionFence:id=>freeze.openFence(id) });
    let authority=open(); cleanup.push(()=>authority.close());
    const lifecycle=()=>createEmptyCampaignLifecycle({ dataRoot:root,lifetimeLease:lease,authority,freeze,enabled,boundary });
    return { root,get lease(){ return lease; },get freeze(){ return freeze; },get authority(){ return authority; },lifecycle,reopen:({ reboot=false }={})=>{ authority.close(); if(reboot) { lease.release(); lease=acquireLease(root,'application-server'); freeze=createCampaignFreeze({ dataRoot:root }); } authority=open(); cleanup.push(()=>authority.close()); return lifecycle(); } };
}
it('initializes a genuinely new campaign through the mounted SQL path, proves recovery, and latches explicit character initialization',async()=>{
    const f=fixture(),app=express(); app.use(express.json()); app.use(createCanonicalEmptyCampaignRoutes(f.lifecycle()));
    fs.mkdirSync(path.join(f.root,'campaigns')); const legacyBytes=Buffer.from('{"id":"legacy","name":"Never converted"}'); fs.writeFileSync(path.join(f.root,'campaigns/legacy.json'),legacyBytes);
    expect((await request(app).get('/api/authority/capabilities')).body.newEmptyInitialization).toBe(true);
    const body={ requestId:randomUUID(),name:'New direct SQL campaign' },created=await request(app).post('/api/campaigns/new/authority/new-empty').send(body);
    expect(created.status,JSON.stringify(created.body)).toBe(200); expect(created.body).toMatchObject({ stage:'ready',authority:{ selection:'sqlite',stage:'sqlite',gate:'ready',epoch:2,firstWrite:false } });
    expect(f.authority.resolve('legacy')).toMatchObject({ selection:'legacy',adopted:false }); expect(fs.readFileSync(path.join(f.root,'campaigns/legacy.json'))).toEqual(legacyBytes);
    const entry=createStorageCatalog(f.root).inspect('new'),db=openLiveCampaignDb({ file:entry.dbFile,mode:'inspect-readonly' });
    try {
        expect(db.prepare('SELECT count(*) n FROM canonical_genesis').get().n).toBe(1);
        for(const table of ['identity_adoptions','adoption_sources','candidate_initial_payload','turns','entities','command_outcomes']) expect(db.prepare(`SELECT count(*) n FROM ${table}`).get().n).toBe(0);
        expect(db.prepare('SELECT action FROM core_transitions ORDER BY generation').all().map(row=>row.action)).toEqual(['verify','prepare-cutover','commit-cutover']);
    } finally { db.close(); }
    expect(fs.existsSync(path.join(f.root,'canonical-snapshots'))).toBe(false); expect(fs.existsSync(path.join(f.root,'campaigns/new.state.json'))).toBe(false);
    expect((await request(app).post('/api/campaigns/new/authority/new-empty').send(body)).body.binding).toEqual(created.body.binding);
    const oldBinding=created.body.binding; f.reopen(); expect(f.authority.readStory('new').rows).toEqual([]);
    expect(f.authority.campaignMetadata()).toEqual([{ id:'new',name:body.name,canonicalStorage:oldBinding }]);
    f.freeze.register('new','renderer'); const initial=f.authority.hydrate('new').state,user=action=>f.freeze.withRequest({ campaign:'new',session:'renderer',epoch:f.freeze.inspect('new').epoch,category:'save' },action);
    const emptyBackup=await user(()=>f.authority.backupCurrent('new',{ label:'Direct empty genesis' }));
    await user(()=>f.authority.saveState('new',{ requestId:randomUUID(),state:{ ...initial,context:{ ...initial.context,playerCharacter:{ id:'pc',name:'Player',condition:'healthy' },characterProfileData:{ name:'Player',hp:{ current:8,max:10 } } } } },f.authority.stateToken('new')));
    expect(f.authority.resolve('new')).toMatchObject({ firstWrite:true,stage:'retired',storage:oldBinding });
    expect(f.authority.hydrate('new').state.context.characterProfileData.hp).toEqual({ current:8,max:10 });
    expect(fs.existsSync(path.join(f.root,'campaigns/new.state.json'))).toBe(false);
    const saved=f.authority.hydrate('new').state;
    await user(()=>f.authority.saveState('new',{ requestId:randomUUID(),state:{ ...saved,messages:[{ id:'user',role:'user',content:'Begin.',timestamp:1 },{ id:'assistant',role:'assistant',content:'',timestamp:2 }] } },f.authority.stateToken('new')));
    const begun=await user(()=>f.authority.transitionDraft('new',{ action:'begin',transitionId:randomUUID(),kind:'initial',profileId:'constrained-local-v1',sourceMessageId:'user',assistantMessageId:'assistant',archivedUserText:'Begin.' },oldBinding));
    const text='  First direct SQL Story 雪.\n',finished=await user(()=>f.authority.transitionDraft('new',{ action:'finish',transitionId:randomUUID(),setId:begun.document.activeSetId,attemptId:begun.attempt.id,status:'completed',text,expectedVersion:begun.version },oldBinding));
    const candidate=canonicalAcceptanceCandidate(finished.document.sets.find(row=>row.id===finished.document.activeSetId),text),storage=Object.fromEntries(['campaignId','incarnation','generation','nonce'].map(key=>[key,oldBinding[key]]));
    let coordinator=createAcceptanceCoordinator({ directory:path.join(f.root,'campaigns'),authorityRouter:f.authority });
    const ticket=await user(()=>coordinator.preflight('new',candidate,storage)),accepted=await user(()=>coordinator.commit('new',{ ticketId:ticket.ticketId,command:ticket.command,bundle:{ groups:['stakes','prologue','pressure','location','agency','repression','bookkeeping','travel','compute'] } }));
    await user(()=>coordinator.acknowledge('new',accepted.logicalKey,accepted.outcome.head)); f.reopen();
    expect(f.authority.readStory('new').rows.at(-1)).toMatchObject({ text,hash:candidate.hash });
    const drain=f.freeze.prepare('new'); f.freeze.acknowledge('new',{ session:'renderer',token:drain.token,drained:true }); await f.freeze.seal('new',{ token:drain.token,verifyResolved:()=>f.authority.assertQuiescent('new') });
    const restore=createGenerationRestore({ dataRoot:f.root,lifetimeLease:f.lease,authority:f.authority,freeze:f.freeze });
    await restore.restore('new',{ requestId:randomUUID(),timestamp:emptyBackup.timestamp,freezeToken:drain.token });
    expect(f.authority.resolve('new')).toMatchObject({ stage:'retired',firstWrite:true,gate:'ready' }); expect(f.authority.readStory('new').rows).toEqual([]);
    coordinator=createAcceptanceCoordinator({ directory:path.join(f.root,'campaigns'),authorityRouter:f.authority });
    expect((await coordinator.preflight('new',candidate,storage)).outcome).toEqual(accepted.outcome);
},30000);
it('keeps initialization disabled by default and refuses historical source or an existing storage incarnation',async()=>{
    const disabled=fixture({ enabled:false }); await expect(disabled.lifecycle().initialize('new',{ requestId:randomUUID(),name:'New' })).rejects.toThrow('new-empty-initialization-disabled');
    const f=fixture(); fs.mkdirSync(path.join(f.root,'campaigns')); fs.writeFileSync(path.join(f.root,'campaigns/new.state.json'),'{}');
    await expect(f.lifecycle().initialize('new',{ requestId:randomUUID(),name:'Existing' })).rejects.toThrow('new-empty-requires-absent-legacy-source');
    expect(fs.readFileSync(path.join(f.root,'campaigns/new.state.json'),'utf8')).toBe('{}');
    createStorageCatalog(f.root).classifyLegacy('classified');
    await expect(f.lifecycle().initialize('classified',{ requestId:randomUUID(),name:'Existing slot' })).rejects.toThrow('new-empty-conflicting-storage-incarnation');
});

for(const point of ['empty-campaign-intent','empty-campaign-fenced','empty-campaign-schema-created','empty-campaign-before-genesis-commit','empty-campaign-sql-returned','empty-campaign-publish','empty-campaign-backup','empty-campaign-proof','empty-campaign-readiness','empty-campaign-readiness-returned','empty-campaign-release-freeze','empty-campaign-freeze-released']) it(`recovers direct initialization at ${point} with one canonical identity and no initial latch`,async()=>{
    let stop=true;
    const f=fixture({ boundary:stage=>{ if(stop && stage===point) { stop=false; throw new Error('initialization-stopped'); } } }),body={ requestId:randomUUID(),name:'New campaign' };
    await expect(f.lifecycle().initialize('new',body)).rejects.toThrow('initialization-stopped');
    const restarted=f.reopen({ reboot:true }),state=f.freeze.inspect('new');
    if(['draining','frozen'].includes(state.phase)) {
        await expect(restarted.initialize('new',body)).rejects.toThrow('campaign-freeze-fence-conflict');
        f.freeze.register('new','first'); f.freeze.register('new','second');
        const renewed=f.freeze.resume('new',{ token:state.token,expectedEpoch:state.epoch });
        f.freeze.acknowledge('new',{ session:'first',token:renewed.token,drained:true });
        await expect(restarted.resume('new',{ requestId:body.requestId,freezeToken:renewed.token })).rejects.toThrow('renderer-drain-required');
        f.freeze.acknowledge('new',{ session:'second',token:renewed.token,drained:true });
        expect((await restarted.resume('new',{ requestId:body.requestId,freezeToken:renewed.token })).stage).toBe('ready');
    } else expect((await restarted.initialize('new',body)).stage).toBe('ready');
    const selected=f.authority.resolve('new'); expect(selected).toMatchObject({ gate:'ready',firstWrite:false,stage:'sqlite' });
    const db=openLiveCampaignDb({ file:createStorageCatalog(f.root).inspect('new').dbFile,mode:'inspect-readonly' });
    try {
        expect(db.prepare('SELECT count(*) n FROM canonical_genesis').get().n).toBe(1);
        expect(db.prepare("SELECT count(*) n FROM core_transitions WHERE action='commit-cutover'").get().n).toBe(1);
        expect(db.prepare('SELECT sum(first_write) n FROM domain_authority').get().n).toBe(0);
    } finally { db.close(); }
},30000);

for(const damage of ['missing-genesis','corrupt-genesis','missing-db']) it(`keeps a new SQL campaign recovery-only after ${damage} without creating a legacy owner`,async()=>{
    const f=fixture(); await f.lifecycle().initialize('new',{ requestId:randomUUID(),name:'New' });
    const entry=createStorageCatalog(f.root).inspect('new'),genesis=path.join(path.dirname(entry.dbFile),'evidence/genesis.json');
    f.authority.close();
    if(damage==='missing-genesis') fs.renameSync(genesis,genesis+'.unavailable');
    else if(damage==='corrupt-genesis') fs.writeFileSync(genesis,'{}');
    else fs.renameSync(entry.dbFile,entry.dbFile+'.unavailable');
    f.reopen(); expect(()=>f.authority.hydrate('new')).toThrow();
    expect(f.authority.campaignMetadata()).toMatchObject([{ id:'new',recoveryOnly:true }]);
    expect(fs.existsSync(path.join(f.root,'campaigns/new.state.json'))).toBe(false);
    if(damage==='missing-db') expect(fs.existsSync(entry.dbFile)).toBe(false);
},30000);

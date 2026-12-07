import { campaignFreezeRequestScope } from '../../routes/campaignFreeze.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach,it,expect } from 'vitest';
import { openLiveCampaignDb,liveTransaction } from '../../db/liveCampaignDb.js';
import { CampaignRepository } from '../../repositories/live/CampaignRepository.js';
import { CanonicalRepository } from '../../repositories/live/CanonicalRepository.js';
import { AuthorityRepository } from '../../repositories/live/AuthorityRepository.js';
import { createStorageCatalog } from '../../services/canonicalAdoption/storageCatalog.js';
import { createAuthorityRouter } from '../../services/canonicalAuthority/router.js';
import { createCanonicalAuthorityRoutes } from '../../routes/canonicalAuthority.js';
import { registerCoreAuthority,legacyRemainderRequestScope } from '../../lib/coreAuthorityBoundary.js';
import { acceptanceWriteGuard } from '../../lib/acceptanceWriteGuard.js';
import { publishDurable,byteVersion } from '../../lib/durablePublication.js';
import { readJson,writeJson } from '../../lib/fileStore.js';
import { storyHash,canonical,digest,hash } from '../../repositories/live/value.js';
import { randomUUID } from 'node:crypto';
import { createAcceptanceCoordinator } from '../../services/acceptanceCoordinator.js';
import { canonicalAcceptanceCandidate } from '@narrative/engine/contracts/canonicalDraftLifecycle';
import { captureLegacyShadowOperations } from '../../routes/canonicalShadow.js';
import { readIndexAt,writeIndexAt } from '../../services/archiveRepository.js';
import { createCampaignFreeze } from '../../services/canonicalAuthority/campaignFreeze.js';
import { captureSnapshot } from '../../services/campaignMigration/snapshot.js';
import { isolatedRestoreLiveBackup,verifyLiveBackup } from '../../services/canonicalAuthority/backup.js';
import { createAcceptanceArchiveEmbedding } from '../../services/acceptanceArchiveEmbedding.js';
import { stageIsolatedBackupRuntime } from '../../services/canonicalAuthority/isolatedRuntime.js';
import { acquireLease } from '../../lib/dataDirectoryLease.js';
import { createShadowLifecycle } from '../../services/canonicalAuthority/shadowLifecycle.js';
import { importCanonicalSnapshot } from '../../services/canonicalAdoption/import.js';

const roots=[],cleanup=[];
afterEach(()=>{
    for (const close of cleanup.splice(0)) close();
    for (const root of roots.splice(0)) {
        if (path.dirname(path.resolve(root))!==path.resolve(os.tmpdir()) || !path.basename(root).startsWith('phase4-router-')) throw new Error('unsafe-test-cleanup');
        fs.rmSync(root,{ recursive:true,force:true });
    }
});
async function fixture(stage='sqlite',turns=1) {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'phase4-router-')); roots.push(root);
    const directory=path.join(root,'campaigns'); fs.mkdirSync(directory);
    const scenes=Array.from({ length:turns },(_,index)=>({ sceneId:String(index+1).padStart(3,'0'),user:'Wait.',text:turns===1?'SQL accepted Story.':'SQL Story '+index }));
    const source=path.join(directory,'source.state.json'),bytes=Buffer.from(JSON.stringify({ context:{},messages:turns===1?[{ id:'frozen',role:'user',content:'Frozen legacy evidence' }]:scenes.flatMap((scene,index)=>[{ id:'user-'+index,role:'user',content:scene.user },{ id:'assistant-'+index,role:'assistant',content:scene.text,sceneId:scene.sceneId }]) })); fs.writeFileSync(source,bytes);
    for(const id of ['source','second']) {
        fs.writeFileSync(path.join(directory,id+'.json'),JSON.stringify({ id,name:id }));
        if(id==='second') fs.writeFileSync(path.join(directory,id+'.state.json'),JSON.stringify({ context:{},messages:[] }));
        const rows=id==='source'?scenes:[{ sceneId:'001',user:'Second.',text:'Second SQL Story.' }];
        fs.writeFileSync(path.join(directory,id+'.archive.index.json'),JSON.stringify(rows.map(row=>({ sceneId:row.sceneId }))));
        fs.writeFileSync(path.join(directory,id+'.archive.md'),rows.map(row=>`## SCENE ${row.sceneId}\n*synthetic*\n\n**[USER]**\n${row.user}\n\n**[GM]**\n${row.text}\n\n---\n\n`).join(''));
    }
    const catalog=createStorageCatalog(root);
    async function initialize(id) {
        const lease=acquireLease(root,'application-server'),freeze=createCampaignFreeze({ dataRoot:root }),runtime=createAuthorityRouter({ dataRoot:root,recoveryFence:(key,token)=>freeze.assertFrozen(key,token) });
        try {
            const lifecycle=createShadowLifecycle({ dataRoot:root,lifetimeLease:lease,authority:runtime,freeze,cutoverEnabled:true }),requestId=randomUUID(),preview=await lifecycle.preview(id,{ requestId });
            await lifecycle.publish(id,{ requestId,previewDigest:preview.report.digest }); const frozen=freeze.prepare(id);
            await lifecycle.prepare(id,{ requestId,freezeToken:frozen.token }); await lifecycle.convert(id,{ requestId,freezeToken:frozen.token });
            const record=JSON.parse(fs.readFileSync(path.join(root,'authority/campaign-operations',id,requestId,'operation.json'),'utf8'));
            for(const workspace of [record.cutover.preProofWorkspace,record.cutover.cutoverProofWorkspace]) cleanup.push(()=>{
                if(path.dirname(path.resolve(workspace))!==path.resolve(os.tmpdir()) || !path.basename(workspace).startsWith('phase4-isolated-proof-')) throw new Error('unsafe-proof-cleanup');
                fs.rmSync(workspace,{ recursive:true,force:true });
            });
        } finally { runtime.close(); lease.release(); }
    }
    if(stage==='sqlite') {
        await initialize('source'); const inspected=catalog.inspect('source'),authority=createAuthorityRouter({ dataRoot:root }); cleanup.push(()=>authority.close());
        return { root,directory,source,bytes,binding:Object.fromEntries(['campaignId','adoptionDigest','incarnation','generation','nonce'].map(key=>[key,inspected.binding[key]])),dbFile:inspected.dbFile,catalog,authority,initializeSecond:()=>initialize('second') };
    }
    catalog.classifyLegacyInventory(['source','second']); const legacy=catalog.read().entries.find(row=>row.storageKey==='source');
    captureSnapshot({ dataRoot:root,campaign:'source',artifactRoot:path.join(root,'captures'),artifactKey:'initial' });
    const snapshot=path.join(root,'captures/initial/snapshot'),file=path.join(root,'candidate.sqlite'),db=openLiveCampaignDb({ file,mode:'create-candidate' }),imported=importCanonicalSnapshot({ db,snapshot,incarnation:legacy.incarnation,generation:'generation-one',nonce:'nonce-one' }),campaigns=new CampaignRepository(db);
    cleanup.push(()=>{ if(db.open) db.close(); });
    const binding=Object.fromEntries(['campaignId','adoptionDigest','incarnation','generation','nonce'].map(key=>[key,campaigns.binding()[key]])); db.close();
    catalog.replace(catalog.read().version,entries=>entries.map(entry=>entry.storageKey==='source'?{ ...entry,...binding,rootKey:'root-one',phase:'adopting' }:entry));
    const generationRoot=path.join(root,'live-campaigns/root-one/generations/generation-one'); fs.mkdirSync(generationRoot,{ recursive:true });
    const dbFile=path.join(generationRoot,'campaign.sqlite'); fs.renameSync(file,dbFile);
    fs.mkdirSync(path.join(generationRoot,'legacy'),{ recursive:true }); fs.writeFileSync(path.join(generationRoot,'legacy/remainders.json'),canonical(imported.remainders));
    fs.mkdirSync(path.join(generationRoot,'evidence'),{ recursive:true }); fs.cpSync(snapshot,path.join(generationRoot,'evidence/initial'),{ recursive:true });
    fs.writeFileSync(path.join(root,'live-campaigns/root-one/campaign.json'),JSON.stringify({ format:'live-campaign-v1',...binding }));
    catalog.replace(catalog.read().version,entries=>entries.map(entry=>entry.storageKey==='source'?{ ...entry,phase:'ready' }:entry));
    const authority=createAuthorityRouter({ dataRoot:root }); cleanup.push(()=>authority.close());
    return { root,directory,source,bytes,binding,dbFile,catalog,authority };
}
it('selects one production owner from SQL and serves bounded Story reads without touching frozen source',async()=>{
    const f=await fixture(),app=express(); app.use(createCanonicalAuthorityRoutes(f.authority));
    const status=await request(app).get('/api/campaigns/source/authority/status');
    expect(status.status).toBe(200); expect(status.body).toMatchObject({ selection:'sqlite',gate:'ready',stage:'sqlite',firstWrite:false,epoch:2 });
    const result=await request(app).get('/api/campaigns/source/story?limit=1');
    expect(result.status).toBe(200); expect(result.body.rows[0]).toMatchObject({ user_text:'Wait.',text:'SQL accepted Story.' });
    expect(fs.readFileSync(f.source)).toEqual(f.bytes);
    expect((await request(app).get('/api/campaigns/source/story?limit=201')).status).toBe(409);
},30000);
it('hydrates and accepts through the production router with 3000 historical turns and a bounded working window',async()=>{
    const f=await fixture('sqlite',3000),app=express(); app.use(createCanonicalAuthorityRoutes(f.authority));
    const hydrated=await request(app).get('/api/campaigns/source/state');
    expect(hydrated.status,JSON.stringify(hydrated.body)).toBe(200);
    expect(hydrated.body.messages).toHaveLength(200); expect(hydrated.body.messages[0].id).toBe('user-2900');
    const state={ ...hydrated.body,messages:[...hydrated.body.messages.slice(-198),{ id:'fresh-user',role:'user',content:'Wait.' },{ id:'fresh-assistant',role:'assistant',content:'' }] };
    await f.authority.saveState('source',{ requestId:randomUUID(),state },f.authority.stateToken('source'));
    const storage=f.authority.resolve('source').storage;
    const begun=await f.authority.transitionDraft('source',{ action:'begin',transitionId:randomUUID(),kind:'initial',sourceMessageId:'fresh-user',assistantMessageId:'fresh-assistant',archivedUserText:'Wait.',profileId:'constrained-local-v1' },storage);
    const text='Exact bounded acceptance.',finished=await f.authority.transitionDraft('source',{ action:'finish',transitionId:randomUUID(),setId:begun.document.activeSetId,attemptId:begun.attempt.id,status:'completed',text,expectedVersion:begun.version },storage);
    const set=finished.document.sets.find(row=>row.id===finished.document.activeSetId),candidate=canonicalAcceptanceCandidate(set,text),coordinator=createAcceptanceCoordinator({ directory:f.directory,authorityRouter:f.authority });
    const prepared=await coordinator.preflight('source',candidate,Object.fromEntries(['campaignId','incarnation','generation','nonce'].map(key=>[key,storage[key]])));
    const accepted=await coordinator.commit('source',{ ticketId:prepared.ticketId,command:prepared.command,bundle:{ groups:['stakes','prologue','pressure','location','agency','repression','bookkeeping','travel','compute'] } });
    const publication=await coordinator.publication('source',accepted.logicalKey);
    expect(publication.state.messages).toHaveLength(200); expect(publication.state.messages.at(-1).content).toBe(text);
    expect(publication.index.length).toBeLessThanOrEqual(100);
    await coordinator.acknowledge('source',accepted.logicalKey,accepted.outcome.head);
    const residual=JSON.parse(fs.readFileSync(path.join(path.dirname(f.dbFile),'legacy/remainders.json'),'utf8'));
    expect(residual.state.messages).toHaveLength(6002); expect(residual['archive.index']).toHaveLength(3001);
    expect(f.authority.readScenes('source',['001'])[0].content).toContain('SQL Story 0');
    f.authority.close(); expect(f.authority.hydrate('source').state.messages).toHaveLength(200);
    expect(fs.readFileSync(f.source)).toEqual(f.bytes);
},240000);
it('bounds connection reuse and never evicts a campaign pinned across an asynchronous operation',async()=>{
    const f=await fixture(); f.authority.close();
    await f.initializeSecond();
    const bounded=createAuthorityRouter({ dataRoot:f.root,maxConnections:1 }); cleanup.push(()=>bounded.close());
    expect(bounded.readStory('source',{ limit:1 }).rows[0].text).toBe('SQL accepted Story.');
    await bounded.withCampaignConnection('source',async()=>{
        await Promise.resolve();
        expect(bounded.connectionStatus()).toEqual({ limit:1,open:1,pinned:1 });
        expect(()=>bounded.readStory('second')).toThrow('campaign-connection-capacity');
        expect(()=>bounded.close()).toThrow('campaign-connection-in-use');
    });
    expect(bounded.readStory('second').rows[0].text).toBe('Second SQL Story.');
    expect(bounded.connectionStatus()).toEqual({ limit:1,open:1,pinned:0 });
    expect(bounded.readStory('source').rows[0].text).toBe('SQL accepted Story.');
},30000);
it('never selects a published shadow/candidate as gameplay authority',async()=>{
    const f=await fixture('shadow');
    expect(f.authority.resolve('source')).toMatchObject({ selection:'legacy',stage:'shadow',gate:'candidate' });
    expect(f.authority.dispatch('source',{ legacy:()=> 'legacy path',sqlite:()=>{ throw new Error('candidate selected'); } })).toBe('legacy path');
    expect(()=>f.authority.readStory('source')).toThrow('candidate-authority-unavailable');
},30000);
it('cannot resume pending required residual writes through a resolver read while frozen',async()=>{
    const f=await fixture(); f.authority.close();
    const generationRoot=path.dirname(f.dbFile),legacy=path.join(generationRoot,'legacy'); fs.mkdirSync(legacy,{ recursive:true });
    const file=path.join(legacy,'remainders.json'),before=Buffer.from(canonical({ state:{ context:{ worldDay:1 },messages:[] } })),after=Buffer.from(canonical({ state:{ context:{ worldDay:2 },messages:[] } })); fs.writeFileSync(file,before);
    const db=openLiveCampaignDb({ file:f.dbFile,mode:'open-live',binding:f.binding });
    try { liveTransaction(db,()=>{
        const command=new CampaignRepository(db).allocate('command',f.binding.campaignId);
        db.prepare("INSERT INTO legacy_effect_batches VALUES (?,?,'pending')").run(f.binding.campaignId,command);
        db.prepare("INSERT INTO legacy_effect_steps VALUES (?,?,0,'legacy/remainders.json',?,?,?,'pending')").run(f.binding.campaignId,command,byteVersion(before),byteVersion(after),canonical({ afterBase64:after.toString('base64') }));
    }); } finally { db.close(); }
    const freeze=createCampaignFreeze({ dataRoot:f.root }); freeze.register('source','renderer'); const prepared=freeze.prepare('source');
    freeze.acknowledge('source',{ session:'renderer',token:prepared.token,drained:true }); await freeze.seal('source',{ token:prepared.token,verifyResolved:()=>{} });
    const authority=createAuthorityRouter({ dataRoot:f.root,guardWrite:id=>freeze.assertWrite(id) }); cleanup.push(()=>authority.close());
    expect(()=>authority.readStory('source')).toThrow('campaign-frozen'); expect(fs.readFileSync(file)).toEqual(before);
    const inspected=openLiveCampaignDb({ file:f.dbFile,mode:'inspect-readonly',binding:f.binding });
    try { expect(inspected.prepare('SELECT status FROM legacy_effect_steps').get().status).toBe('pending'); expect(inspected.prepare('SELECT sum(first_write) n FROM domain_authority').get().n).toBe(0); } finally { inspected.close(); }
    const opened=freeze.cancel('source',{ token:prepared.token });
    const selected=freeze.withRequest({ campaign:'source',session:'renderer',epoch:opened.epoch,category:'save' },()=>authority.resolve('source'));
    expect(selected).toMatchObject({ selection:'sqlite',firstWrite:false }); expect(fs.readFileSync(file)).toEqual(after); expect(fs.readFileSync(f.source)).toEqual(f.bytes);
},30000);
it('durably records dirty shadow source versions and independently detects notification gaps after reopen',async()=>{
    const f=await fixture('shadow'),app=express(); app.use(express.json());
    app.use('/api/campaigns/:id',captureLegacyShadowOperations(f.authority));
    app.put('/api/campaigns/:id/state',(_req,res)=>{ fs.writeFileSync(f.source,JSON.stringify({ context:{ worldDay:2 },messages:[] })); res.json({ saved:true }); });
    app.use(createCanonicalAuthorityRoutes(f.authority));
    const initial=f.authority.observeShadow('source');
    expect(initial).toMatchObject({ ready:false,pending:1 });
    expect((await request(app).put('/api/campaigns/source/state').send({})).body).toEqual({ saved:true });
    const notified=f.authority.observeShadow('source');
    expect(notified.version).toBeGreaterThan(initial.version); expect(notified.pending).toBe(2);
    f.authority.close();
    fs.writeFileSync(f.source,JSON.stringify({ context:{ worldDay:3 },messages:[] }));
    const status=await request(app).get('/api/campaigns/source/authority/status');
    expect(status.status).toBe(200); expect(status.body.shadow).toMatchObject({ ready:false,pending:3 });
    const db=openLiveCampaignDb({ file:f.dbFile,mode:'inspect-readonly',binding:f.binding });
    try {
        const observation=db.prepare('SELECT inventory FROM shadow_observations ORDER BY ordinal DESC LIMIT 1').get();
        expect(JSON.parse(observation.inventory).find(row=>row.path==='campaigns/source.state.json')).toMatchObject({ presence:'present',bytes:fs.statSync(f.source).size });
        expect(db.prepare('SELECT error_code FROM shadow_backlog ORDER BY ordinal DESC LIMIT 1').get().error_code).toBe('notification-gap-or-source-drift');
    } finally { db.close(); }
    expect(f.authority.resolve('source').selection).toBe('legacy');
},30000);
it('does not fail successful legacy gameplay when the shadow observer fails',async()=>{
    const failed=[],app=express();
    app.use('/api/campaigns/:id',captureLegacyShadowOperations({ observeShadow:()=>{ throw new Error('candidate unavailable'); } },{ onFailure:code=>failed.push(code) }));
    app.put('/api/campaigns/:id/state',(_req,res)=>res.json({ saved:true }));
    expect((await request(app).put('/api/campaigns/source/state')).body).toEqual({ saved:true });
    expect(failed).toEqual(['shadow-notification-failed']);
},30000);
it('records a return to previously seen source bytes as a new shadow observation',async()=>{
    const f=await fixture('shadow'),first=f.authority.observeShadow('source');
    expect(first.pending).toBe(1);
    fs.writeFileSync(f.source,JSON.stringify({ context:{ worldDay:2 },messages:[] }));
    expect(f.authority.observeShadow('source').pending).toBe(2);
    fs.writeFileSync(f.source,f.bytes);
    const returned=f.authority.observeShadow('source');
    expect(returned.error).toBeUndefined(); expect(returned.pending).toBe(3); expect(returned.fingerprint).toBe(first.fingerprint);
    f.authority.close(); expect(f.authority.observeShadow('source').pending).toBe(3);
},30000);
it('keeps observing source currentness while a prepared SQL fence pauses shadow projection',async()=>{
    const f=await fixture('shadow'); f.authority.close(); const db=openLiveCampaignDb({ file:f.dbFile,mode:'open-live',binding:f.binding });
    try { liveTransaction(db,()=>{ const control=new AuthorityRepository(db,f.binding.campaignId); control.transition('verify',{ sourceDigest:'source',proofDigest:'verified' }); control.transition('prepare-cutover'); }); } finally { db.close(); }
    const first=f.authority.observeShadow('source');
    expect(first.error).toBeUndefined(); expect(first.projection).toEqual({ processed:0,status:'paused-by-fence' });
    expect(f.authority.observeShadow('source').pending).toBe(first.pending);
},30000);
it('backs up retained historical assets through the production router and restores with original paths unavailable',async()=>{
    const f=await fixture(),generationRoot=path.dirname(f.dbFile),freeze=createCampaignFreeze({ dataRoot:f.root });
    fs.mkdirSync(path.join(generationRoot,'legacy'),{ recursive:true }); fs.writeFileSync(path.join(generationRoot,'legacy/remainders.json'),JSON.stringify({ state:{ context:{ worldDay:1 },messages:[] } }));
    fs.writeFileSync(path.join(f.directory,'source.json'),JSON.stringify({ id:'source',name:'Synthetic backup' }));
    captureSnapshot({ dataRoot:f.root,campaign:'source',artifactRoot:path.join(f.root,'capture'),artifactKey:'before' });
    fs.mkdirSync(path.join(generationRoot,'evidence'),{ recursive:true }); fs.cpSync(path.join(f.root,'capture/before/snapshot'),path.join(generationRoot,'evidence/final'),{ recursive:true,errorOnExist:true });
    f.authority.close();
    const assetReference='/assets/campaigns/source/scene-images/retained.png',assetFile=path.join(f.directory,'source/scene-images/retained.png');
    fs.mkdirSync(path.dirname(assetFile),{ recursive:true }); fs.writeFileSync(assetFile,Buffer.from('required retained historical asset'));
    await f.authority.editArchive('source',{ requestId:randomUUID(),sceneId:'001',assistantContent:'![Retained scene]('+assetReference+')' },f.authority.stateToken('source'));
    await f.authority.editArchive('source',{ requestId:randomUUID(),sceneId:'001',assistantContent:'SQL accepted Story.' },f.authority.stateToken('source'));
    f.authority.close();
    const authority=createAuthorityRouter({ dataRoot:f.root,recoveryFence:(id,token)=>freeze.assertFrozen(id,token) }); cleanup.push(()=>authority.close());
    const prepared=freeze.prepare('source'); await freeze.seal('source',{ token:prepared.token,verifyResolved:()=>{} });
    const destination=path.join(f.root,'recovery-artifact');
    const artifact=await authority.backupGeneration('source',{ destination,freezeToken:prepared.token });
    const assets=JSON.parse(fs.readFileSync(path.join(destination,'assets-manifest.json')));
    expect(assets.assets.find(row=>row.reference===assetReference)).toMatchObject({ required:true,hash:expect.any(String) });
    expect(verifyLiveBackup(destination).members.map(row=>row.path)).toEqual(expect.arrayContaining(['campaign.sqlite','catalog.json','campaign.json','legacy/remainders.json','evidence/final/manifest.json','assets-manifest.json']));
    const damaged=path.join(f.root,'damaged-artifact'); fs.cpSync(destination,damaged,{ recursive:true,errorOnExist:true });
    const asset=assets.assets.find(row=>row.reference===assetReference),manifest=JSON.parse(fs.readFileSync(path.join(damaged,'manifest.json'))),assetBytes=Buffer.from(canonical({ ...assets,assets:assets.assets.filter(row=>row.reference!==assetReference) }));
    fs.writeFileSync(path.join(damaged,'assets-manifest.json'),assetBytes); fs.unlinkSync(path.join(damaged,asset.member));
    const { digest:_digest,...body }=manifest;
    body.members=body.members.filter(row=>row.path!==asset.member).map(row=>row.path==='assets-manifest.json'?{ ...row,hash:hash(assetBytes),bytes:assetBytes.length }:row);
    fs.writeFileSync(path.join(damaged,'manifest.json'),canonical({ ...body,digest:digest(body) }));
    expect(()=>verifyLiveBackup(damaged)).toThrow('missing-live-asset-reference-closure');
    authority.close();
    const proofRoot=fs.mkdtempSync(path.join(os.tmpdir(),'phase4-router-proof-')); roots.push(proofRoot);
    const detachedBackup=path.join(proofRoot,'artifact'); fs.cpSync(destination,detachedBackup,{ recursive:true,errorOnExist:true });
    if(path.dirname(path.resolve(f.root))!==path.resolve(os.tmpdir()) || !path.basename(f.root).startsWith('phase4-router-')) throw new Error('unsafe-test-source-relocation');
    const unavailable=f.root+'.unavailable'; fs.renameSync(f.root,unavailable);
    try {
        const proof=isolatedRestoreLiveBackup({ backup:detachedBackup,restoreRoot:path.join(proofRoot,'isolated-recovery'),unavailableRoots:[f.root],forbiddenRoots:[f.root,process.cwd()] });
        expect(proof).toMatchObject({ status:'verified',artifactDigest:artifact.artifactDigest,campaign:f.binding.campaignId });
        const restored=stageIsolatedBackupRuntime({ backup:detachedBackup,dataRoot:path.join(proofRoot,'runtime'),unavailableRoots:[f.root],forbiddenRoots:[f.root,process.cwd()] });
        expect(fs.readFileSync(path.join(restored.dataRoot,'campaigns/source/scene-images/retained.png'))).toEqual(Buffer.from('required retained historical asset'));
        const lease=acquireLease(restored.dataRoot,'application-server'),runtime=createAuthorityRouter({ dataRoot:restored.dataRoot });
        try {
            expect(runtime.readStory('source').rows[0].text).toBe('SQL accepted Story.');
            const state=runtime.projection('source').state;
            await runtime.saveState('source',{ requestId:randomUUID(),state:{ ...state,messages:[{ id:'restored-user',role:'user',content:'Continue from the artifact.',timestamp:1 },{ id:'restored-assistant',role:'assistant',content:'',timestamp:2 }] } },runtime.stateToken('source'));
            expect(runtime.resolve('source').firstWrite).toBe(true);
            const begun=await runtime.transitionDraft('source',{ action:'begin',transitionId:randomUUID(),kind:'initial',profileId:'constrained-local-v1',sourceMessageId:'restored-user',assistantMessageId:'restored-assistant',archivedUserText:'Continue from the artifact.' },f.binding);
            expect(runtime.resolve('source')).toMatchObject({ firstWrite:true,stage:'retired' });
            const finished=await runtime.transitionDraft('source',{ action:'finish',transitionId:randomUUID(),setId:begun.document.activeSetId,attemptId:begun.attempt.id,status:'completed',text:'Exact restored SQL Story.',expectedVersion:begun.version },f.binding);
            const set=finished.document.sets.find(row=>row.id===finished.document.activeSetId),candidate=canonicalAcceptanceCandidate(set,'Exact restored SQL Story.');
            const coordinator=createAcceptanceCoordinator({ directory:path.join(restored.dataRoot,'campaigns'),authorityDirectory:path.join(restored.dataRoot,'authority'),authorityRouter:runtime });
            const binding=Object.fromEntries(['campaignId','incarnation','generation','nonce'].map(key=>[key,f.binding[key]])),prepared=await coordinator.preflight('source',candidate,binding);
            const accepted=await coordinator.commit('source',{ ticketId:prepared.ticketId,command:prepared.command,bundle:{ groups:['stakes','prologue','pressure','location','agency','repression','bookkeeping','travel','compute'] } });
            await coordinator.acknowledge('source',accepted.logicalKey,accepted.outcome.head);
            runtime.close();
            expect(runtime.readStory('source').rows.at(-1)).toMatchObject({ text:'Exact restored SQL Story.',hash:candidate.hash });
            expect(await coordinator.preflight('source',candidate,{ nonce:'stale' })).toMatchObject({ status:'duplicate',outcome:accepted.outcome });
            expect(runtime.readScenes('source',[accepted.outcome.sceneId])[0].content).toContain('Exact restored SQL Story.');
        } finally { runtime.close(); lease.release(); }
        expect(fs.readFileSync(path.join(unavailable,'campaigns/source.state.json'))).toEqual(f.bytes);
    } finally { fs.renameSync(unavailable,f.root); }
},30000);
it('rejects old direct core reads/writes at the sink and does not turn a missing SQL DB into a legacy fallback',async()=>{
    const f=await fixture(); cleanup.push(registerCoreAuthority(f.directory,f.authority));
    expect(()=>readJson(f.source,{})).toThrow('legacy-core-access-retired');
    expect(()=>writeJson(f.source,{ context:{} })).toThrow('legacy-core-access-retired');
    f.authority.close(); fs.renameSync(f.dbFile,f.dbFile+'.unavailable');
    expect(()=>readJson(f.source,{})).toThrow('adopted-db-missing');
    expect(()=>f.authority.resolve('source')).toThrow('adopted-db-missing');
    expect(fs.readFileSync(f.source)).toEqual(f.bytes);
},30000);
it('keeps a never-converted campaign on the existing path without creating catalog or SQLite storage',()=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'phase4-router-')); roots.push(root);
    const authority=createAuthorityRouter({ dataRoot:root }); cleanup.push(()=>authority.close());
    expect(authority.dispatch('old',{ legacy:()=>42,sqlite:()=>0 })).toBe(42);
    expect(fs.readdirSync(root)).toEqual([]);
},30000);
for(const profile of ['current','constrained-local-v1']) it(`keeps optional SQL recall once-only under the ${profile} profile without touching frozen journals`,async()=>{
    const f=await fixture(),legacy=path.join(path.dirname(f.dbFile),'legacy'); fs.mkdirSync(legacy,{ recursive:true });
    fs.writeFileSync(path.join(legacy,'remainders.json'),JSON.stringify({ state:{ context:{},messages:[{ id:'user',role:'user',content:'Wait.',timestamp:1 },{ id:'assistant',role:'assistant',content:'',timestamp:2 }] } }));
    const begun=await f.authority.transitionDraft('source',{ action:'begin',transitionId:randomUUID(),kind:'initial',profileId:profile,sourceMessageId:'user',assistantMessageId:'assistant',archivedUserText:'Wait.' },f.binding);
    const finished=await f.authority.transitionDraft('source',{ action:'finish',transitionId:randomUUID(),setId:begun.document.activeSetId,attemptId:begun.attempt.id,status:'completed',text:'SQL recall Story.',expectedVersion:begun.version },f.binding);
    const set=finished.document.sets.find(row=>row.id===finished.document.activeSetId),candidate=canonicalAcceptanceCandidate(set,'SQL recall Story.');
    const coordinator=createAcceptanceCoordinator({ directory:f.directory,authorityDirectory:path.join(f.root,'authority'),authorityRouter:f.authority });
    const storage=Object.fromEntries(['campaignId','incarnation','generation','nonce'].map(key=>[key,f.binding[key]]));
    const prepared=await coordinator.preflight('source',candidate,storage),accepted=await coordinator.commit('source',{ ticketId:prepared.ticketId,command:prepared.command,bundle:{ groups:['stakes','prologue','pressure','location','agency','repression','bookkeeping','travel','compute'] } });
    await coordinator.acknowledge('source',accepted.logicalKey,accepted.outcome.head);
    let embedded=0,stored=0;
    const dispatch=createAcceptanceArchiveEmbedding({ authorityRouter:f.authority,embed:async()=>{ embedded++; return new Float32Array([.5,.5]); },buildText:entry=>'scene '+entry.sceneId,store:()=>{ stored++; } });
    await dispatch({ campaignId:'source',logicalKey:accepted.logicalKey }); f.authority.close();
    await dispatch({ campaignId:'source',logicalKey:accepted.logicalKey });
    expect(embedded).toBe(profile==='current'?1:0); expect(stored).toBe(embedded);
    const db=openLiveCampaignDb({ file:f.dbFile,mode:'inspect-readonly',binding:f.binding });
    try { expect(JSON.parse(db.prepare('SELECT inputs FROM acceptance_preparations WHERE operation_key=?').get(accepted.logicalKey).inputs).derivedRecallStatus).toBe(profile==='current'?'produced':'suppressed-by-profile'); } finally { db.close(); }
    expect(fs.readFileSync(f.source)).toEqual(f.bytes);
    expect(fs.existsSync(path.join(f.directory,'source.drafts.json'))).toBe(false);
    expect(fs.existsSync(path.join(f.directory,'source.acceptance.json'))).toBe(false);
},30000);
it('persists the mounted draft lifecycle in SQL, freezes original journals and replays exact requests after reopen',async()=>{
    const f=await fixture(),legacy=path.join(path.dirname(f.dbFile),'legacy'); fs.mkdirSync(legacy,{ recursive:true });
    fs.writeFileSync(path.join(legacy,'remainders.json'),JSON.stringify({ state:{ context:{},messages:[{ id:'user-new',role:'user',content:'Wait.',timestamp:1 },{ id:'assistant-new',role:'assistant',content:'',timestamp:2 }] } }));
    const app=express(); app.use(express.json()); app.use(createCanonicalAuthorityRoutes(f.authority));
    const storage=encodeURIComponent(JSON.stringify(f.binding));
    const begin={ action:'begin',transitionId:randomUUID(),kind:'initial',profileId:'current',sourceMessageId:'user-new',assistantMessageId:'assistant-new',archivedUserText:'Wait.' };
    const begun=await request(app).post('/api/campaigns/source/lifecycle').set('X-Phase4-Storage',storage).send(begin);
    expect(begun.status).toBe(200); expect(begun.body.binding).toBe('canonical-lifecycle-v1');
    expect(f.authority.resolve('source')).toMatchObject({ firstWrite:true,stage:'retired' });
    const document=begun.body.document,attempt=begun.body.attempt;
    expect(JSON.parse(fs.readFileSync(path.join(legacy,'remainders.json'))).state.messages).toEqual([{ compatibilityRef:'user-new',timestamp:1 },{ compatibilityRef:'assistant-new',timestamp:2 }]);
    const finish={ action:'finish',transitionId:randomUUID(),setId:document.activeSetId,attemptId:attempt.id,status:'completed',text:'  Exact SQL Story 雪.\n',expectedVersion:begun.body.version,metadata:{ sceneStakes:'tense',tagPresent:true } };
    const finished=await request(app).post('/api/campaigns/source/lifecycle').set('X-Phase4-Storage',storage).send(finish);
    expect(finished.status).toBe(200); expect(finished.body.revision.hash).toBe(storyHash(finish.text));
    expect(f.authority.projection('source').state.messages[1]).toMatchObject({ content:finish.text,draftStatus:'ready',selectedRevisionId:finished.body.revision.id,displayedRevisionId:finished.body.revision.id });
    f.authority.close();
    const retried=await request(app).post('/api/campaigns/source/lifecycle').set('X-Phase4-Storage',encodeURIComponent(JSON.stringify({ ...f.binding,nonce:'stale' }))).send(finish);
    expect(retried.status).toBe(200); expect(retried.body).toMatchObject({ status:'duplicate',revision:finished.body.revision });
    const changed=await request(app).post('/api/campaigns/source/lifecycle').set('X-Phase4-Storage',storage).send({ ...finish,text:'Different semantics' });
    expect(changed.status).toBe(409); expect(changed.body.code).toBe('idempotency-key-reused');
    const coordinator=createAcceptanceCoordinator({ directory:f.directory,authorityDirectory:path.join(f.root,'authority'),authorityRouter:f.authority });
    const set=finished.body.document.sets.find(row=>row.id===finished.body.document.activeSetId),candidate=canonicalAcceptanceCandidate(set,finish.text),storageBinding=Object.fromEntries(['campaignId','incarnation','generation','nonce'].map(key=>[key,f.binding[key]]));
    const prepared=await coordinator.preflight('source',candidate,storageBinding),bundle={ groups:['stakes','prologue','pressure','location','agency','repression','bookkeeping','travel','compute'],npcs:[{ id:'new-keeper',name:'Keeper',condition:'healthy',goals:'keep goal' }],locations:[{ id:'new-place',name:'Courtyard',description:'keep description' }],contextPatch:{ playerCharacter:{ id:'new-player',name:'Player',condition:'healthy' },characterProfileData:{ name:'Player',hp:{ current:10,max:10 },mp:2 },currentPlaceId:'new-place',currentFeature:'gate',inventoryItems:[{ id:'new-coin',name:'Coin',qty:1,notes:'keep note' }],inventory:'- Coin' } };
    expect(prepared.command.binding).toBe('canonical-preparation-v1');
    const accepted=await coordinator.commit('source',{ ticketId:prepared.ticketId,command:prepared.command,bundle });
    expect(accepted).toMatchObject({ status:'accepted',outcome:{ revisionId:candidate.revisionId,hash:candidate.hash,deterministicEffectsComplete:true } });
    expect(f.authority.readStory('source').rows.at(-1)).toMatchObject({ text:finish.text,user_text:'Wait.',hash:candidate.hash });
    const publication=await coordinator.publication('source',accepted.logicalKey);
    expect(publication.state.messages[1]).toMatchObject({ content:finish.text,sceneId:accepted.outcome.sceneId,acceptanceBinding:{ commandId:prepared.command.commandId,revisionId:candidate.revisionId,hash:candidate.hash } });
    expect(publication.state.context).toMatchObject({ currentPlaceId:'new-place',playerCharacter:{ id:'new-player',name:'Player' },characterProfileData:{ hp:{ current:10,max:10 },mp:2 },inventoryItems:[{ id:'new-coin',name:'Coin',qty:1,notes:'keep note' }] });
    expect(publication.state.context.inventory).toBe('- Coin'); expect(f.authority.stateToken('source').readOnlyProjections).toContain('inventory');
    expect(publication.npcs[0]).toMatchObject({ id:'new-keeper',name:'Keeper',goals:'keep goal' });
    await coordinator.acknowledge('source',accepted.logicalKey,accepted.outcome.head);
    let releaseRecall,enterRecall,storedRecall=0;
    const recallEntered=new Promise(resolve=>{ enterRecall=resolve; }),recallBlocked=new Promise(resolve=>{ releaseRecall=resolve; });
    const recall=createAcceptanceArchiveEmbedding({ authorityRouter:f.authority,embed:async()=>{ enterRecall(); await recallBlocked; return new Float32Array([1,0]); },buildText:entry=>'scene '+entry.sceneId,store:()=>{ storedRecall++; } });
    const recallWork=recall({ campaignId:'source',logicalKey:accepted.logicalKey });
    await recallEntered;
    f.authority.close();
    const archive=await request(app).get('/api/campaigns/source/archive/scenes').query({ ids:accepted.outcome.sceneId });
    expect(archive.status).toBe(200);
    expect(archive.body).toHaveLength(1);
    expect(archive.body[0]).toMatchObject({ sceneId:accepted.outcome.sceneId });
    expect(archive.body[0].content).toContain(`**[GM]**\n${finish.text}\n\n---`);
    expect(archive.body[0].content).toContain('**[USER]**\nWait.');
    expect((await request(app).get('/api/campaigns/source/archive')).body).toMatchObject({ exists:true,sceneCount:2 });
    expect((await request(app).get('/api/campaigns/source/archive/next-scene')).body).toEqual({ sceneNumber:accepted.outcome.sceneNumber+1,sceneId:String(accepted.outcome.sceneNumber+1).padStart(3,'0') });
    expect((await request(app).get('/api/campaigns/source/archive/scenes').query({ ids:Array.from({ length:201 },(_,i)=>String(i)).join(',') })).status).toBe(409);
    expect(await coordinator.preflight('source',candidate,{ nonce:'stale' })).toMatchObject({ status:'duplicate',outcome:accepted.outcome });
    expect(await coordinator.commit('source',{ ticketId:prepared.ticketId,command:prepared.command,bundle })).toMatchObject({ status:'duplicate',outcome:accepted.outcome });
    await expect(coordinator.commit('source',{ ticketId:prepared.ticketId,command:prepared.command,bundle:{ ...bundle,changed:true } })).rejects.toThrow('idempotency-key-reused');
    const editPath=`/api/campaigns/source/archive/scenes/${accepted.outcome.sceneId}/assistant`,operation=randomUUID(),beforeEdit=f.authority.stateToken('source');
    const edited=await request(app).patch(editPath).set('X-Campaign-Operation-Id',operation).set('X-Phase3-State-Token',encodeURIComponent(JSON.stringify(beforeEdit))).send({ assistantContent:' Maintained SQL wording.\n' });
    expect(edited.status,JSON.stringify(edited.body)).toBe(200);
    expect(edited.body).toMatchObject({ ok:true,userContent:'Wait.',sceneId:accepted.outcome.sceneId,status:'accepted' });
    releaseRecall(); await recallWork; expect(storedRecall).toBe(0);
    expect(f.authority.readStory('source').rows.at(-1)).toMatchObject({ text:' Maintained SQL wording.\n',hash:storyHash(' Maintained SQL wording.\n') });
    expect(f.authority.projection('source').state.messages[1]).toMatchObject({ content:' Maintained SQL wording.\n',acceptanceBinding:{ hash:candidate.hash } });
    f.authority.close();
    expect((await request(app).patch(editPath).set('X-Campaign-Operation-Id',operation).send({ assistantContent:' Maintained SQL wording.\n' })).body).toEqual({ ...edited.body,status:'duplicate' });
    expect((await request(app).patch(editPath).set('X-Campaign-Operation-Id',operation).send({ assistantContent:'Changed retry' })).body.code).toBe('idempotency-key-reused');
    expect((await request(app).patch(editPath).set('X-Campaign-Operation-Id',randomUUID()).set('X-Phase3-State-Token',encodeURIComponent(JSON.stringify(beforeEdit))).send({ assistantContent:'Stale writer' })).body.code).toBe('canonical-state-version-conflict');
    cleanup.push(registerCoreAuthority(f.directory,f.authority));
    const annotations=express(),indexFile=path.join(f.directory,'source.archive.index.json'); annotations.use(express.json());
    annotations.use('/api/campaigns/:id',legacyRemainderRequestScope(f.directory));
    annotations.put('/api/campaigns/:id/annotations',(req,res)=>{
        try { writeIndexAt(indexFile,req.body); res.json({ saved:true }); }
        catch(error) { res.status(409).json({ code:error.code }); }
    });
    const index=readIndexAt(indexFile),frozenIndex=fs.readFileSync(indexFile),annotationToken=f.authority.stateToken('source'),headBeforeAnnotations=f.authority.readStory('source').source.head;
    const annotated=await request(annotations).put('/api/campaigns/source/annotations').set('X-Phase3-State-Token',encodeURIComponent(JSON.stringify(annotationToken))).send(index.map(row=>({ ...row,witnesses:['Keeper'] })));
    expect(annotated.status,JSON.stringify(annotated.body)).toBe(200);
    expect(readIndexAt(indexFile).find(row=>row.sceneId===accepted.outcome.sceneId)).toMatchObject({ witnesses:['Keeper'],contentHash:candidate.hash });
    expect(f.authority.readStory('source').source.head).toBe(headBeforeAnnotations);
    expect((await request(annotations).put('/api/campaigns/source/annotations').set('X-Phase3-State-Token',encodeURIComponent(JSON.stringify(f.authority.stateToken('source')))).send(readIndexAt(indexFile).map(row=>({ ...row,contentHash:'forged' })))).body.code).toBe('archive-index-core-replacement-rejected');
    expect(()=>readJson(indexFile,[])).toThrow('legacy-core-access-retired');
    expect(fs.readFileSync(indexFile)).toEqual(frozenIndex);
    const inspected=openLiveCampaignDb({ file:f.dbFile,mode:'inspect-readonly',binding:f.binding });
    try {
        const revisions=inspected.prepare('SELECT text FROM turn_revisions WHERE campaign=? ORDER BY created_commit').all(f.binding.campaignId).map(row=>row.text);
        expect(revisions).toContain(finish.text); expect(revisions).toContain(' Maintained SQL wording.\n');
        expect(inspected.prepare('SELECT count(*) n FROM narrative_maintenance WHERE campaign=?').get(f.binding.campaignId).n).toBe(1);
        expect(JSON.parse(inspected.prepare('SELECT inputs FROM acceptance_preparations WHERE operation_key=?').get(accepted.logicalKey).inputs).derivedRecallStatus).toBe('superseded');
    } finally { inspected.close(); }
    const renameId=randomUUID(),rename=await request(app).post('/api/campaigns/source/archive/rename').set('X-Campaign-Operation-Id',renameId).set('X-Phase3-State-Token',encodeURIComponent(JSON.stringify(f.authority.stateToken('source')))).send({ from:'Wait',to:'Pause' });
    expect(rename.status,JSON.stringify(rename.body)).toBe(200);
    expect(rename.body).toMatchObject({ ok:true,scenesTouched:2,status:'accepted' });
    expect(f.authority.readStory('source').rows.map(row=>row.user_text)).toEqual(['Pause.','Pause.']);
    expect(f.authority.projection('source').state.messages[0].content).toBe('Pause.');
    expect(await coordinator.preflight('source',candidate,{ nonce:'stale' })).toMatchObject({ status:'duplicate',outcome:accepted.outcome });
    f.authority.close();
    expect((await request(app).post('/api/campaigns/source/archive/rename').set('X-Campaign-Operation-Id',renameId).send({ from:'Wait',to:'Pause' })).body).toEqual({ ...rename.body,status:'duplicate' });
    const removePath=`/api/campaigns/source/archive/scenes/${accepted.outcome.sceneId}`,removeId=randomUUID();
    const removed=await request(app).delete(removePath).set('X-Campaign-Operation-Id',removeId).set('X-Phase3-State-Token',encodeURIComponent(JSON.stringify(f.authority.stateToken('source'))));
    expect(removed.status,JSON.stringify(removed.body)).toBe(200);
    expect(removed.body).toMatchObject({ ok:true,sceneExisted:true,removedSceneId:accepted.outcome.sceneId,status:'accepted' });
    expect(f.authority.readScenes('source',[accepted.outcome.sceneId])).toEqual([]);
    const afterRemoval=f.authority.projection('source').state;
    expect(afterRemoval.messages).toEqual([]);
    const followup={ ...afterRemoval,messages:[{ id:'follow-user',role:'user',content:'Next action.',timestamp:3 },{ id:'follow-assistant',role:'assistant',content:'',timestamp:4 }] };
    expect((await f.authority.saveState('source',{ requestId:randomUUID(),state:followup },f.authority.stateToken('source'))).status).toBe('accepted');
    expect(f.authority.projection('source').state.messages.map(row=>row.id)).toEqual(['follow-user','follow-assistant']);
    f.authority.close();
    expect((await request(app).delete(removePath).set('X-Campaign-Operation-Id',removeId)).body).toEqual({ ...removed.body,status:'duplicate' });
    const next=await request(app).post('/api/campaigns/source/lifecycle').set('X-Phase4-Storage',storage).send({ action:'begin',transitionId:randomUUID(),kind:'initial',profileId:'current',sourceMessageId:'follow-user',assistantMessageId:'follow-assistant',archivedUserText:'Next action.' });
    expect(next.status,JSON.stringify(next.body)).toBe(200);
    const discarded=await request(app).post('/api/campaigns/source/lifecycle').set('X-Phase4-Storage',storage).send({ action:'discard',transitionId:randomUUID(),setId:next.body.document.activeSetId,expectedVersion:next.body.version });
    expect(discarded.status,JSON.stringify(discarded.body)).toBe(200);
    const from=await request(app).delete('/api/campaigns/source/archive/scenes-from/001').set('X-Campaign-Operation-Id',randomUUID()).set('X-Phase3-State-Token',encodeURIComponent(JSON.stringify(f.authority.stateToken('source'))));
    expect(from.status,JSON.stringify(from.body)).toBe(200); expect(from.body).toMatchObject({ ok:true,removedFrom:'001',condenserResetRecommended:true });
    const clearId=randomUUID(),cleared=await request(app).delete('/api/campaigns/source/archive').set('X-Campaign-Operation-Id',clearId).set('X-Phase3-State-Token',encodeURIComponent(JSON.stringify(f.authority.stateToken('source'))));
    expect(cleared.status,JSON.stringify(cleared.body)).toBe(200); expect(cleared.body).toMatchObject({ ok:true,chaptersCleared:true });
    expect(f.authority.readStory('source').rows).toEqual([]);
    expect(f.authority.storyStatus('source').next.sceneNumber).toBe(accepted.outcome.sceneNumber+1);
    f.authority.close();
    expect((await request(app).delete('/api/campaigns/source/archive').set('X-Campaign-Operation-Id',clearId)).body).toEqual({ ...cleared.body,status:'duplicate' });
    expect(fs.readFileSync(f.source)).toEqual(f.bytes);
    expect(fs.existsSync(path.join(f.directory,'source.drafts.json'))).toBe(false);
    expect(fs.existsSync(path.join(f.directory,'source.acceptance.json'))).toBe(false);
},30000);
it('routes checked residual state saves to the live generation, rejects stale saves, and preserves original bytes',async()=>{
    const f=await fixture(),legacy=path.join(path.dirname(f.dbFile),'legacy'); fs.mkdirSync(legacy,{ recursive:true });
    fs.writeFileSync(path.join(legacy,'remainders.json'),JSON.stringify({ state:{ context:{ worldDay:1,unswitched:'preserve' },messages:[],retainedRoot:'preserve' } }));
    const app=express(); app.use(express.json()); app.use(createCanonicalAuthorityRoutes(f.authority));
    const loaded=await request(app).get('/api/campaigns/source/state'),token=loaded.headers['x-phase3-state-token'];
    expect(loaded.status).toBe(200); expect(JSON.parse(decodeURIComponent(token)).format).toBe('canonical-state-save-token-v1');
    const body={ requestId:randomUUID(),state:{ ...loaded.body,context:{ ...loaded.body.context,worldDay:2 },pinnedExcerpts:['retained note'] } };
    const saved=await request(app).post('/api/campaigns/source/core/state-save').set('X-Phase3-State-Token',token).send(body);
    expect(saved.status).toBe(200); expect(saved.body.value.saved).toBe(true);
    expect(f.authority.resolve('source')).toMatchObject({ firstWrite:false,stage:'sqlite' });
    const reopened=await request(app).get('/api/campaigns/source/state');
    expect(reopened.body).toMatchObject({ context:{ worldDay:2,unswitched:'preserve' },retainedRoot:'preserve',pinnedExcerpts:['retained note'] });
    const stale=await request(app).post('/api/campaigns/source/core/state-save').set('X-Phase3-State-Token',token).send({ ...body,requestId:randomUUID() });
    expect(stale.status).toBe(409); expect(stale.body.code).toBe('canonical-state-version-conflict');
    const replay=await request(app).post('/api/campaigns/source/core/state-save').send(body);
    expect(replay.status).toBe(200); expect(replay.body.status).toBe('duplicate');
    expect(fs.readFileSync(f.source)).toEqual(f.bytes);
},30000);
it('transfers existing campaign-container inventory to an explicitly created PC in the same inserting command',async()=>{
    const f=await fixture(),legacy=path.join(path.dirname(f.dbFile),'legacy'); fs.mkdirSync(legacy,{ recursive:true });
    fs.writeFileSync(path.join(legacy,'remainders.json'),JSON.stringify({ state:{ context:{},messages:[] } }));
    const app=express(); app.use(express.json()); app.use(createCanonicalAuthorityRoutes(f.authority));
    const save=state=>request(app).post('/api/campaigns/source/core/state-save').set('X-Phase3-State-Token',encodeURIComponent(JSON.stringify(f.authority.stateToken('source')))).send({ requestId:randomUUID(),state });
    const initial=await save({ context:{ inventoryItems:[{ id:'coin',name:'Coin',qty:3,notes:'retained' }] },messages:[],onStageNpcIds:[] });
    expect(initial.status,JSON.stringify(initial.body)).toBe(200);
    const before=f.authority.projection('source').state;
    expect(before.onStageNpcIds).toEqual([]);
    const created=await save({ ...before,context:{ ...before.context,playerCharacter:{ id:'new-player',name:'Player',condition:'healthy' },characterProfileData:{ name:'Player',hp:{ current:10,max:10 } },inventoryItems:[{ ...before.context.inventoryItems[0],qty:2 }] } });
    expect(created.status,JSON.stringify(created.body)).toBe(200);
    expect(f.authority.projection('source').state.context).toMatchObject({ playerCharacter:{ id:'new-player' },inventoryItems:[{ id:'coin',qty:2,notes:'retained' }] });
    const npc=await request(app).post('/api/campaigns/source/core/collections/npcs').set('X-Phase3-State-Token',encodeURIComponent(JSON.stringify(f.authority.stateToken('source')))).send({ requestId:randomUUID(),value:[{ id:'off-stage',name:'Keeper',condition:'healthy',goals:'retain' }] });
    expect(npc.status,JSON.stringify(npc.body)).toBe(200);
    expect(f.authority.projection('source').state.onStageNpcIds).toEqual([]);
    const controlPath='/api/campaigns/source/core/entities/off-stage/control',controlToken=f.authority.stateToken('source'),controlRequest={ requestId:randomUUID(),controller:'human',expectedControlVersion:f.authority.readControl('source','off-stage').version };
    expect((await request(app).get(controlPath)).body).toMatchObject({ controller:'engine',primaryPc:false,version:1,source:{ owner:'sqlite.identity' } });
    const controlled=await request(app).put(controlPath).set('X-Phase3-State-Token',encodeURIComponent(JSON.stringify(controlToken))).send(controlRequest);
    expect(controlled.status,JSON.stringify(controlled.body)).toBe(200);
    expect((await request(app).get(controlPath)).body).toMatchObject({ controller:'human',version:2 });
    expect((await request(app).put(controlPath).set('X-Phase3-State-Token',encodeURIComponent(JSON.stringify(controlToken))).send({ requestId:randomUUID(),controller:'engine' })).body.code).toBe('canonical-state-version-conflict');
    expect((await request(app).put(controlPath).send({ ...controlRequest,provenance:{ origin:'current-user-action' } })).body.code).toBe('invalid-host-control-request');
    expect((await request(app).put('/api/campaigns/source/core/entities/new-player/control').set('X-Phase3-State-Token',encodeURIComponent(JSON.stringify(f.authority.stateToken('source')))).send({ requestId:randomUUID(),controller:'engine',expectedControlVersion:f.authority.readControl('source','new-player').version })).body.code).toBe('invalid-entity-control');
    f.authority.close();
    expect((await request(app).put(controlPath).send(controlRequest)).body).toMatchObject({ status:'duplicate',value:controlled.body.value });
    const db=openLiveCampaignDb({ file:f.dbFile,mode:'inspect-readonly',binding:f.binding });
    try {
        const owners=db.prepare('SELECT o.end_commit,e.kind FROM item_ownership o JOIN entities e ON e.campaign=o.campaign AND e.id=o.holder ORDER BY o.start_commit').all();
        expect(owners).toEqual([{ end_commit:expect.any(Number),kind:'container' },{ end_commit:null,kind:'pc' }]);
        expect(db.prepare("SELECT p.on_stage FROM presence p JOIN entities e ON e.campaign=p.campaign AND e.id=p.entity WHERE e.kind='npc'").get().on_stage).toBe(0);
    } finally { db.close(); }
    expect(fs.readFileSync(f.source)).toEqual(f.bytes);
},30000);
it('routes actor creation, PC initialization, inventory and retirement through checked production adapters',async()=>{
    const f=await fixture(),legacy=path.join(path.dirname(f.dbFile),'legacy'); fs.mkdirSync(legacy,{ recursive:true });
    fs.writeFileSync(path.join(legacy,'remainders.json'),JSON.stringify({ state:{ context:{},messages:[] },npcs:[],locations:[],'mod-enemies-instances':[] }));
    const app=express(); app.use(express.json()); app.use(createCanonicalAuthorityRoutes(f.authority));
    const token=()=>encodeURIComponent(JSON.stringify(f.authority.stateToken('source')));
    const collection=(family,value,requestId=randomUUID())=>request(app).post('/api/campaigns/source/core/collections/'+family).set('X-Phase3-State-Token',token()).send({ requestId,value });
    expect((await collection('locations',[{ id:'a',name:'Inn',description:'keep description',condition:'descriptive place condition' }])).status).toBe(200);
    expect((await collection('npcs',[{ id:'npc',name:'Keeper',condition:'healthy',goals:'keep goal' }])).status).toBe(200);
    const renamed=await collection('npcs',[{ ...f.authority.readFamily('source','npcs')[0],name:'Renamed keeper' }]); expect(renamed.status,JSON.stringify(renamed.body)).toBe(200); expect(f.authority.readFamily('source','npcs')[0].aliases).toBe('');
    expect((await collection('mod-enemies-instances',[{ id:'wolf',displayName:'Wolf',currentHp:9,maxHp:10,currentBarrier:2,maxBarrier:2,conditions:['alert'],initiative:7 }])).status).toBe(200);
    const before=f.authority.hydrate('source').state,state={ ...before,context:{ ...before.context,playerCharacter:{ id:'new-pc',name:'Player',condition:'healthy' },characterProfileData:{ name:'Player',hp:{ current:10,max:10 },mp:3 },currentPlaceId:'a',currentFeature:'door',inventoryItems:[{ id:'coin',name:'Coin',qty:3,notes:'keep note' }] },onStageNpcIds:['npc'] };
    const created=await request(app).post('/api/campaigns/source/core/state-save').set('X-Phase3-State-Token',token()).send({ requestId:randomUUID(),state });
    expect(created.status).toBe(200);
    const projected=f.authority.hydrate('source').state;
    expect(projected.context).toMatchObject({ playerCharacter:{ id:'new-pc',name:'Player',condition:'healthy' },characterProfileData:{ name:'Player',hp:{ current:10,max:10 },mp:3 },currentPlaceId:'a',currentFeature:'door',inventoryItems:[{ id:'coin',name:'Coin',qty:3,notes:'keep note' }] });
    expect(projected.onStageNpcIds).toEqual(['npc']);
    const { rememberStateSaveToken }=await import('../../../src/store/campaignStateTransport');
    const { canonicalPlayerView }=await import('../../../src/store/canonicalPlayerView');
    rememberStateSaveToken('source',f.authority.stateToken('source'));
    const profile={ ...projected.context.characterProfileData,name:'Renamed player' },renamedPlayer=canonicalPlayerView('source',projected.context,{ ...projected.context,characterProfileData:profile },{ characterProfileData:profile });
    const playerSaved=await request(app).post('/api/campaigns/source/core/state-save').set('X-Phase3-State-Token',token()).send({ requestId:randomUUID(),state:{ ...projected,context:renamedPlayer } });
    expect(playerSaved.status,JSON.stringify(playerSaved.body)).toBe(200);
    expect(f.authority.hydrate('source').state.context).toMatchObject({ playerCharacter:{ name:'Renamed player' },characterProfileData:{ name:'Renamed player',hp:{ current:10,max:10 },mp:3 } });
    const deletedPlace=await collection('locations',[]);
    expect(deletedPlace.status).toBe(409); expect(deletedPlace.body.code).toBe('entity-still-in-use');
    const damaged=[{ ...f.authority.readFamily('source','mod-enemies-instances')[0],currentHp:7,currentBarrier:0,conditions:['wounded'] }];
    expect((await collection('mod-enemies-instances',damaged)).status).toBe(200);
    expect(f.authority.readFamily('source','mod-enemies-instances')[0]).toMatchObject({ currentHp:7,currentBarrier:0,conditions:['wounded'],initiative:7 });
    expect((await collection('npcs',[])).status).toBe(200);
    expect(f.authority.hydrate('source').state.onStageNpcIds).toEqual([]);
    const reused=await collection('npcs',[{ id:'npc',name:'Different keeper' }]);
    expect(reused.status).toBe(409); expect(reused.body.code).toBe('canonical-alias-already-consumed');
    const remainders=JSON.parse(fs.readFileSync(path.join(legacy,'remainders.json')));
    expect(remainders.locations[0]).toMatchObject({ compatibilityRef:'a',description:'keep description',condition:'descriptive place condition' });
    expect(remainders['mod-enemies-instances'][0]).toEqual({ compatibilityRef:'wolf',initiative:7 });
    expect(remainders.state.context.inventoryRemainders).toEqual([{ compatibilityRef:'coin',notes:'keep note' }]);
    expect(remainders.state.context.characterProfileData).not.toHaveProperty('name');
    expect(fs.readFileSync(f.source)).toEqual(f.bytes);
},30000);
it('redirects an existing noncore file route to remainders and fences a competing delayed writer',async()=>{
    const f=await fixture(),legacy=path.join(path.dirname(f.dbFile),'legacy'),source=path.join(f.directory,'source.lore.json'),original=Buffer.from('[{"id":"frozen","content":"original evidence"}]'); fs.mkdirSync(legacy,{ recursive:true }); fs.writeFileSync(source,original);
    fs.writeFileSync(path.join(legacy,'remainders.json'),JSON.stringify({ state:{ context:{},messages:[] },lore:[{ id:'live',content:'current remainder' }] }));
    cleanup.push(registerCoreAuthority(f.directory,f.authority));
    const app=express(); app.use(express.json()); app.use('/api/campaigns/:id',legacyRemainderRequestScope(f.directory)); app.use('/api/campaigns/:id',acceptanceWriteGuard(f.directory));
    let release,entered; const waiting=new Promise(resolve=>{ release=resolve; }),started=new Promise(resolve=>{ entered=resolve; });
    app.get('/api/campaigns/:id/lore',(req,res)=>res.json(readJson(source,[])));
    app.put('/api/campaigns/:id/lore',(req,res)=>{ writeJson(source,req.body); res.json({ ok:true }); });
    app.patch('/api/campaigns/:id/lore/delayed',async(req,res,next)=>{ entered(); await waiting; try { writeJson(source,req.body); res.json({ ok:true }); } catch(error) { next(error); } });
    app.use((error,req,res,_next)=>res.status(error.statusCode ?? 409).json({ code:error.code ?? error.message }));
    expect((await request(app).get('/api/campaigns/source/lore')).body).toEqual([{ id:'live',content:'current remainder' }]);
    const token=encodeURIComponent(JSON.stringify(f.authority.stateToken('source')));
    const delayed=request(app).patch('/api/campaigns/source/lore/delayed').set('X-Phase3-State-Token',token).send([{ id:'late',content:'stale' }]).then(response=>response);
    await started;
    const saved=await request(app).put('/api/campaigns/source/lore').set('X-Phase3-State-Token',token).send([{ id:'live',content:'new remainder' }]);
    expect(saved.status).toBe(200); expect(saved.headers['x-phase3-state-token']).toBeTruthy();
    release(); const stale=await delayed;
    expect(stale.status).toBe(409); expect(stale.body.code).toBe('canonical-state-version-conflict');
    expect(readJson(source)).toEqual([{ id:'live',content:'new remainder' }]);
    expect(fs.readFileSync(source)).toEqual(original);
    expect(()=>publishDurable(source,Buffer.from('[]'))).toThrow('original-source-frozen');
    expect(f.authority.resolve('source').firstWrite).toBe(false);
},30000);

it('keeps no-PC sheet defaults as a noncore creation template and adopts HP only in the explicit PC creation command',async()=>{
    const f=await fixture(),legacy=path.join(path.dirname(f.dbFile),'legacy'); fs.mkdirSync(legacy,{ recursive:true }); const remainderFile=path.join(legacy,'remainders.json'); fs.writeFileSync(remainderFile,JSON.stringify({ state:{ context:{},messages:[] } }));
    const app=express(); app.use(express.json()); app.use(createCanonicalAuthorityRoutes(f.authority));
    const save=state=>request(app).post('/api/campaigns/source/core/state-save').set('X-Phase3-State-Token',encodeURIComponent(JSON.stringify(f.authority.stateToken('source')))).send({ requestId:randomUUID(),state });
    expect((await save({ context:{ characterProfileData:{ name:'',hp:{ current:20,max:20 } } },messages:[] })).body.code).toBe('health-without-explicit-pc');
    const initialized=await save({ playerCreationTemplate:{ hp:{ current:20,max:20 } },context:{ characterProfileData:{ name:'',notes:'creation draft' } },messages:[] }); expect(initialized.status,JSON.stringify(initialized.body)).toBe(200); expect(f.authority.resolve('source').firstWrite).toBe(false);
    const displayed=f.authority.projection('source').state; expect(displayed.context.characterProfileData.hp).toEqual({ current:20,max:20 }); expect(JSON.parse(fs.readFileSync(remainderFile)).state.context.characterProfileData).toEqual({ name:'',notes:'creation draft' });
    const created=await save({ ...displayed,context:{ ...displayed.context,playerCharacter:{ id:'new-pc',name:'Player' },characterProfileData:{ ...displayed.context.characterProfileData,name:'Player' } } }); expect(created.status,JSON.stringify(created.body)).toBe(200);
    expect(f.authority.projection('source').state.context.characterProfileData.hp).toEqual({ current:20,max:20 }); expect(f.authority.projection('source').state.playerCreationTemplate).toBeUndefined();
    expect(JSON.parse(fs.readFileSync(remainderFile)).state).not.toHaveProperty('playerCreationTemplate'); expect(f.authority.resolve('source')).toMatchObject({ stage:'retired',firstWrite:true });
    expect((await save({ ...f.authority.projection('source').state,playerCreationTemplate:{ hp:{ current:4,max:20 } } })).body.code).toBe('profile-template-requires-no-player');
},30000);

it('uses native coherent-generation backup on the existing public backup route without freezing or latching gameplay',async()=>{
    const f=await fixture(),generationRoot=path.dirname(f.dbFile),freeze=createCampaignFreeze({ dataRoot:f.root });
    fs.mkdirSync(path.join(generationRoot,'legacy'),{ recursive:true }); fs.writeFileSync(path.join(generationRoot,'legacy/remainders.json'),JSON.stringify({ state:{ context:{},messages:[] } }));
    fs.writeFileSync(path.join(f.directory,'source.json'),JSON.stringify({ id:'source',name:'Synthetic native backup' })); captureSnapshot({ dataRoot:f.root,campaign:'source',artifactRoot:path.join(f.root,'capture'),artifactKey:'source' });
    fs.mkdirSync(path.join(generationRoot,'evidence'),{ recursive:true }); fs.cpSync(path.join(f.root,'capture/source/snapshot'),path.join(generationRoot,'evidence/source'),{ recursive:true }); f.authority.close();
    const authority=createAuthorityRouter({ dataRoot:f.root,guardWrite:id=>freeze.assertWrite(id),admissionFence:id=>freeze.openFence(id) }); cleanup.push(()=>authority.close());
    const app=express(); app.use(express.json()); app.use('/api/campaigns/:id',campaignFreezeRequestScope(freeze)); app.use(createCanonicalAuthorityRoutes(authority));
    freeze.register('source','backup-renderer');
    const response=await request(app).post('/api/campaigns/source/backup').set('X-Campaign-Session','backup-renderer').set('X-Campaign-Writer-Epoch',String(freeze.read('source').epoch)).send({ label:'Manual SQL backup',trigger:'manual',isAuto:false }); expect(response.status,JSON.stringify(response.body)).toBe(200);
    expect(response.body.format).toBe('phase4-campaign-backup-v1'); const backup=path.join(f.root,'backups/canonical',f.binding.incarnation,response.body.artifactKey),manifest=verifyLiveBackup(backup);
    expect(manifest.state.control.every(row=>row.first_write===0)).toBe(true); expect(authority.resolve('source').firstWrite).toBe(false); expect(fs.readFileSync(f.source)).toEqual(f.bytes); expect(freeze.read('source').phase).toBe('open');
    const timestamp=response.body.timestamp,url='/api/campaigns/source/backups',manifestBytes=fs.readFileSync(path.join(backup,'manifest.json'));
    const readBackup=url=>request(app).get(url).set('X-Campaign-Session','backup-renderer').set('X-Campaign-Writer-Epoch',String(freeze.read('source').epoch));
    expect((await readBackup(url)).body.backups).toMatchObject([{ timestamp,label:'Manual SQL backup',artifactKey:response.body.artifactKey }]);
    expect((await readBackup(url+'/'+timestamp)).body).toMatchObject({ artifactDigest:manifest.digest,meta:{ timestamp } });
    const mutate=(method,body)=>request(app)[method](url+'/'+timestamp).set('X-Campaign-Session','backup-renderer').set('X-Campaign-Writer-Epoch',String(freeze.read('source').epoch)).send(body);
    expect((await mutate('patch',{ label:'Renamed recovery point' })).body).toMatchObject({ ok:true,meta:{ label:'Renamed recovery point' } });
    expect(fs.readFileSync(path.join(backup,'manifest.json'))).toEqual(manifestBytes); expect(verifyLiveBackup(backup).digest).toBe(manifest.digest);
    expect((await readBackup(url)).body.backups[0].label).toBe('Renamed recovery point');
    expect((await mutate('delete',{})).body).toEqual({ ok:true,quarantined:true });
    expect((await mutate('delete',{})).body).toEqual({ ok:true,quarantined:true });
    expect((await readBackup(url)).body.backups).toEqual([]); expect((await readBackup(url+'/'+timestamp)).status).toBe(409);
    expect(verifyLiveBackup(path.join(path.dirname(backup),'.quarantine',response.body.artifactKey)).digest).toBe(manifest.digest);
    expect(authority.resolve('source').firstWrite).toBe(false);
},30000);

it('keeps generated inventory text readonly across checked item edits and rejects conflicting prose',async()=>{
    const f=await fixture(),legacy=path.join(path.dirname(f.dbFile),'legacy'); fs.mkdirSync(legacy,{ recursive:true }); const file=path.join(legacy,'remainders.json'); fs.writeFileSync(file,JSON.stringify({ state:{ context:{},messages:[] } }));
    const app=express();app.use(express.json());app.use(createCanonicalAuthorityRoutes(f.authority));
    const save=state=>request(app).post('/api/campaigns/source/core/state-save').set('X-Phase3-State-Token',encodeURIComponent(JSON.stringify(f.authority.stateToken('source')))).send({ requestId:randomUUID(),state });
    const initial=await save({ context:{ inventoryItems:[{ id:'coin',name:'Coin',qty:2,notes:'keep' }],inventory:'- 2x Coin' },messages:[] }); expect(initial.status,JSON.stringify(initial.body)).toBe(200); expect(f.authority.stateToken('source').readOnlyProjections).toEqual(['inventory']);
    const state=f.authority.projection('source').state,context={ ...state.context,inventoryItems:[{ ...state.context.inventoryItems[0],qty:3 }] };delete context.inventory;
    const changed=await save({ ...state,context }); expect(changed.status,JSON.stringify(changed.body)).toBe(200); expect(f.authority.projection('source').state.context.inventory).toBe('- 3x Coin');
    expect(JSON.parse(fs.readFileSync(file)).state.context).not.toHaveProperty('inventory'); expect(JSON.parse(fs.readFileSync(file)).state.context.inventoryRemainders).toEqual([{ compatibilityRef:'coin',notes:'keep' }]);
    expect((await save({ ...f.authority.projection('source').state,context:{ ...f.authority.projection('source').state.context,inventory:'- Coin\n- Unclassified treasure' } })).body.code).toBe('unclassified-legacy-inventory-text'); expect(f.authority.projection('source').state.context.inventoryItems[0].qty).toBe(3);
},30000);

it('binds acceptance to SQL control and blocks autonomous human goals without losing the selected Story',async()=>{
    const f=await fixture(),groups=['stakes','prologue','pressure','location','agency','repression','bookkeeping','travel','compute'];
    await f.authority.saveCollection('source',{ requestId:randomUUID(),family:'npcs',value:[{ id:'controlled',name:'Controlled',goals:'User goal',wants:{ short:[],medium:[],long:'Protect home' } }] },f.authority.stateToken('source'));
    const controlRequest={ requestId:randomUUID(),entity:'controlled',controller:'human',expectedControlVersion:f.authority.readControl('source','controlled').version };
    await f.authority.setControl('source',controlRequest,f.authority.stateToken('source'));
    expect((await f.authority.setControl('source',controlRequest,null)).status).toBe('duplicate');
    await expect(f.authority.setControl('source',{ ...controlRequest,requestId:randomUUID(),controller:'engine' },f.authority.stateToken('source'))).rejects.toThrow('stale-control-version');
    await expect(f.authority.setControl('source',{ requestId:randomUUID(),entity:'controlled',controller:'engine' },f.authority.stateToken('source'))).rejects.toThrow('invalid-host-control-request');
    const state=f.authority.hydrate('source').state;
    await f.authority.saveState('source',{ requestId:randomUUID(),state:{ ...state,messages:[{ id:'user',role:'user',content:'Wait.',timestamp:1 },{ id:'assistant',role:'assistant',content:'',timestamp:2 }] } },f.authority.stateToken('source'));
    const begun=await f.authority.transitionDraft('source',{ action:'begin',transitionId:randomUUID(),kind:'initial',profileId:'constrained-local-v1',sourceMessageId:'user',assistantMessageId:'assistant',archivedUserText:'Wait.' },f.binding);
    const text='The party waits.',finished=await f.authority.transitionDraft('source',{ action:'finish',transitionId:randomUUID(),setId:begun.document.activeSetId,attemptId:begun.attempt.id,status:'completed',text,expectedVersion:begun.version },f.binding);
    const candidate=canonicalAcceptanceCandidate(finished.document.sets.find(row=>row.id===finished.document.activeSetId),text),coordinator=createAcceptanceCoordinator({ directory:f.directory,authorityDirectory:path.join(f.root,'authority'),authorityRouter:f.authority });
    const storage=Object.fromEntries(['campaignId','incarnation','generation','nonce'].map(key=>[key,f.binding[key]])),prepared=await coordinator.preflight('source',candidate,storage);
    expect(prepared.coreControl.controllers.controlled).toMatchObject({ controller:'human',primaryPc:false,version:2 });
    expect(prepared.coreControl.source).toMatchObject({ owner:'sqlite.identity',formatEpoch:2,storage });
    await expect(coordinator.commit('source',{ ticketId:prepared.ticketId,command:prepared.command,bundle:{ groups,npcs:prepared.npcs.map(row=>({ ...row,goals:'Model-selected goal',controller:'engine' })) } })).rejects.toThrow('human-controlled-agency-requires-user-action');
    expect(f.authority.readStory('source').rows).toHaveLength(1); expect(f.authority.readFamily('source','npcs')[0].goals).toBe('User goal');
    const accepted=await coordinator.commit('source',{ ticketId:prepared.ticketId,command:prepared.command,bundle:{ groups } }); await coordinator.acknowledge('source',accepted.logicalKey,accepted.outcome.head);
    expect(f.authority.readStory('source').rows.at(-1).text).toBe(text);
    await f.authority.setControl('source',{ requestId:randomUUID(),entity:'controlled',controller:'engine',expectedControlVersion:f.authority.readControl('source','controlled').version },f.authority.stateToken('source'));
    const db=openLiveCampaignDb({ file:f.dbFile,mode:'inspect-readonly',binding:f.binding });
    try { expect(JSON.parse(db.prepare('SELECT inputs FROM acceptance_preparations WHERE operation_key=?').get(accepted.logicalKey).inputs).frozen.preparation.coreControl.controllers.controlled.controller).toBe('human'); }
    finally { db.close(); }
},30000);

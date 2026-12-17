import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { afterEach,expect,it } from 'vitest';
import { acquireLease } from '../../lib/dataDirectoryLease.js';
import { createAuthorityRouter } from '../../services/canonicalAuthority/router.js';
import { createShadowLifecycle } from '../../services/canonicalAuthority/shadowLifecycle.js';
import { createShadowLifecycleRoutes } from '../../routes/canonicalShadowLifecycle.js';
import { createGenerationRestore } from '../../services/canonicalAuthority/generationRestore.js';
import { createCanonicalRestoreRoutes } from '../../routes/canonicalRestore.js';
import { createGenerationRollback } from '../../services/canonicalAuthority/generationRollback.js';
import { createCanonicalRollbackRoutes } from '../../routes/canonicalRollback.js';
import { createCanonicalAuthorityRoutes,rejectRetiredLegacyRoutes } from '../../routes/canonicalAuthority.js';
import { campaignFreezeRequestScope } from '../../routes/campaignFreeze.js';
import { createCampaignAssetsRouter } from '../../routes/campaignAssets.js';
import { verifyLiveBackup } from '../../services/canonicalAuthority/backup.js';
import { hash } from '../../repositories/live/value.js';
import { createStorageCatalog } from '../../services/canonicalAdoption/storageCatalog.js';
import { openLiveCampaignDb } from '../../db/liveCampaignDb.js';
import { createCampaignFreeze } from '../../services/canonicalAuthority/campaignFreeze.js';
import { proveLiveRecoveryArtifact } from '../../services/canonicalAuthority/isolatedProof.js';
import { createAcceptanceCoordinator } from '../../services/acceptanceCoordinator.js';
import { canonicalAcceptanceCandidate } from '@narrative/engine/contracts/canonicalDraftLifecycle';
import { acceptanceCandidate } from '@narrative/engine/contracts/draftLifecycle';
import { readyLifecycle } from '../fixtures/lifecycleCampaign.js';
import { captureFrozenAdoptedLegacySource } from '../../services/canonicalAdoption/finalCapture.js';
import { adoptedLegacySourceFiles } from '../../services/canonicalAdoption/adoptedLegacySource.js';
import { sealedSources } from '../../services/canonicalAdoption/source.js';
import { capturePersistedBytes } from '../../services/campaignMigration/snapshot.js';
import { validateLifecycleSources } from '../../services/lifecycleValidation.js';
import { maintainLegacyArchive } from '../../services/legacyArchiveMaintenance.js';
import { createRecoveryStatus } from '../../services/canonicalAuthority/recoveryStatus.js';

const roots=[],cleanup=[];
afterEach(()=>{
    for(const close of cleanup.splice(0).reverse()) close();
    for(const root of roots.splice(0)) {
        if(path.dirname(path.resolve(root))!==path.resolve(os.tmpdir()) || !path.basename(root).startsWith('phase4-shadow-lifecycle-')) throw new Error('unsafe-test-cleanup');
        const operations=path.join(root,'authority/campaign-operations/source');
        if(fs.existsSync(operations)) for(const entry of fs.readdirSync(operations,{ withFileTypes:true })) {
            if(!entry.isDirectory() || entry.isSymbolicLink()) continue;
            const file=path.join(operations,entry.name,'operation.json'); if(!fs.existsSync(file)) continue;
            const record=JSON.parse(fs.readFileSync(file,'utf8')),operation=record.cutover;
            for(const workspace of [operation?.preProofWorkspace,operation?.cutoverProofWorkspace,...(record.recoveryWorkspaces ?? [])].filter(Boolean)) {
                if(path.dirname(path.resolve(workspace))!==path.resolve(os.tmpdir()) || !path.basename(workspace).startsWith('phase4-isolated-proof-')) throw new Error('unsafe-proof-cleanup');
                fs.rmSync(workspace,{ recursive:true,force:true });
            }
        }
        const restores=path.join(root,'authority/restore-operations/source');
        if(fs.existsSync(restores)) for(const entry of fs.readdirSync(restores,{ withFileTypes:true })) {
            if(!entry.isDirectory() || entry.isSymbolicLink()) continue;
            const file=path.join(restores,entry.name,'operation.json'); if(!fs.existsSync(file)) continue;
            const record=JSON.parse(fs.readFileSync(file,'utf8'));
            for(const workspace of [record.preWorkspace,record.restoreWorkspace,...(record.recoveryWorkspaces ?? [])].filter(Boolean)) {
                if(path.dirname(path.resolve(workspace))!==path.resolve(os.tmpdir()) || !path.basename(workspace).startsWith('phase4-isolated-proof-')) throw new Error('unsafe-proof-cleanup');
                fs.rmSync(workspace,{ recursive:true,force:true });
            }
        }
        const rollbacks=path.join(root,'authority/rollback-operations/source');
        if(fs.existsSync(rollbacks)) for(const entry of fs.readdirSync(rollbacks,{ withFileTypes:true })) {
            if(!entry.isDirectory() || entry.isSymbolicLink()) continue;
            const file=path.join(rollbacks,entry.name,'operation.json'); if(!fs.existsSync(file)) continue;
            const record=JSON.parse(fs.readFileSync(file,'utf8'));
            for(const workspace of [record.preWorkspace,record.legacyWorkspace,...(record.recoveryWorkspaces ?? [])].filter(Boolean)) {
                if(path.dirname(path.resolve(workspace))!==path.resolve(os.tmpdir()) || !path.basename(workspace).startsWith('phase4-isolated-proof-')) throw new Error('unsafe-proof-cleanup');
                fs.rmSync(workspace,{ recursive:true,force:true });
            }
        }
        fs.rmSync(root,{ recursive:true,force:true });
    }
});
function fixture(boundary=()=>{},cutoverEnabled=false) {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'phase4-shadow-lifecycle-')); roots.push(root);
    const directory=path.join(root,'campaigns'); fs.mkdirSync(directory);
    const sources=new Map();
    for(const id of ['source','other']) for(const [suffix,value] of Object.entries({ '.json':{ id,name:id },'.state.json':{ context:{ worldDay:1 },messages:[] },'.npcs.json':[],'.locations.json':[] })) {
        const file=path.join(directory,id+suffix),bytes=Buffer.from(JSON.stringify(value)); fs.writeFileSync(file,bytes); sources.set(file,bytes);
    }
    let lease=acquireLease(root,'application-server'); cleanup.push(()=>lease.release());
    let freeze=createCampaignFreeze({ dataRoot:root }); const router=()=>createAuthorityRouter({ dataRoot:root,guardWrite:id=>freeze.assertWrite(id),recoveryFence:(id,token)=>freeze.assertFrozen(id,token),admissionFence:id=>freeze.openFence(id) });
    let authority=router(); cleanup.push(()=>authority.close());
    const lifecycle=()=>createShadowLifecycle({ dataRoot:root,lifetimeLease:lease,authority,freeze,cutoverEnabled,boundary });
    return { root,sources,get lease(){ return lease; },get freeze(){ return freeze; },get authority(){ return authority; },lifecycle,reopen:({ reboot=false }={})=>{ authority.close(); if(reboot) { lease.release(); lease=acquireLease(root,'application-server'); freeze=createCampaignFreeze({ dataRoot:root }); } authority=router(); cleanup.push(()=>authority.close()); return lifecycle(); } };
}

it('previews and explicitly publishes an independently verified shadow through mounted host routes without an offline lease',async()=>{
    const f=fixture(),requestId=randomUUID(),app=express(); app.use(express.json()); app.use(createShadowLifecycleRoutes(f.lifecycle()));
    const preview=await request(app).post('/api/campaigns/source/authority/preview').send({ requestId });
    expect(preview.status).toBe(200); expect(preview.body).toMatchObject({ phase:'previewed',report:{ status:'verified',blockers:[],owners:'legacy-runtime' },productionCutoverEnabled:false });
    expect(f.authority.resolve('source')).toMatchObject({ adopted:false,selection:'legacy' });
    const publish=await request(app).post('/api/campaigns/source/authority/shadow').send({ requestId,previewDigest:preview.body.report.digest });
    expect(publish.status).toBe(200); expect(publish.body).toMatchObject({ phase:'published',authority:{ adopted:true,selection:'legacy',stage:'shadow',gate:'candidate',firstWrite:false } });
    expect(()=>f.authority.readStory('source')).toThrow('candidate-authority-unavailable');
    expect(f.authority.resolve('other')).toMatchObject({ adopted:false,selection:'legacy' });
    expect(f.authority.observeShadow('source').ready).toBe(true);
    expect(createRecoveryStatus({ dataRoot:f.root,freeze:f.freeze }).inspect('source')).toMatchObject({ state:'shadow',gameplay:'legacy',control:{ stage:'shadow' },blockers:[] });
    const current=f.reopen(); expect(current.status('source',{ requestId }).phase).toBe('published');
    expect((await current.resume('source',{ requestId,previewDigest:preview.body.report.digest })).phase).toBe('published');
    for(const [file,bytes] of f.sources) expect(fs.readFileSync(file)).toEqual(bytes);
});

for(const point of ['shadow-publication-intent','shadow-catalog-fenced','shadow-db-installed','shadow-portable-installed','shadow-catalog-published']) it(`resumes exact shadow publication after ${point} without reallocating canonical identity`,async()=>{
    let armed=true;
    const f=fixture(stage=>{ if(armed && stage===point) { armed=false; throw new Error('synthetic-interruption'); } }),lifecycle=f.lifecycle(),requestId=randomUUID();
    const preview=await lifecycle.preview('source',{ requestId });
    await expect(lifecycle.publish('source',{ requestId,previewDigest:preview.report.digest })).rejects.toThrow('synthetic-interruption');
    if(!['shadow-publication-intent','shadow-catalog-published'].includes(point)) expect(()=>f.authority.resolve('source')).toThrow();
    const resumed=await f.reopen().resume('source',{ requestId,previewDigest:preview.report.digest });
    expect(resumed.phase).toBe('published'); expect(resumed.authority.storage.adoptionDigest).toBe(preview.report.adoptionDigest);
    const entry=createStorageCatalog(f.root).inspect('source'),db=openLiveCampaignDb({ file:entry.dbFile,mode:'inspect-readonly' });
    try { expect(db.prepare('SELECT count(*) n FROM candidate_initial_payload').get().n).toBe(1); expect(db.prepare('SELECT sum(first_write) n FROM domain_authority').get().n).toBe(0); }
    finally { db.close(); }
    for(const [file,bytes] of f.sources) expect(fs.readFileSync(file)).toEqual(bytes);
});

it('rejects changed source and forged preview receipts before adopting a campaign',async()=>{
    const f=fixture(),lifecycle=f.lifecycle(),requestId=randomUUID(),preview=await lifecycle.preview('source',{ requestId });
    await expect(lifecycle.publish('source',{ requestId,previewDigest:'forged' })).rejects.toThrow('verified-shadow-preview-required');
    fs.writeFileSync(path.join(f.root,'campaigns/source.state.json'),JSON.stringify({ context:{ worldDay:2 },messages:[] }));
    await expect(lifecycle.publish('source',{ requestId,previewDigest:preview.report.digest })).rejects.toThrow('shadow-preview-source-moved');
    expect(f.authority.resolve('source')).toMatchObject({ adopted:false,selection:'legacy' });
});

it('rejects raw campaign deletion while a retained candidate identity exists without selecting candidate gameplay',async()=>{
    const f=fixture(),lifecycle=f.lifecycle(),requestId=randomUUID(),preview=await lifecycle.preview('source',{ requestId });
    await lifecycle.publish('source',{ requestId,previewDigest:preview.report.digest });
    const app=express(); let legacyDeletes=0; app.use('/api/campaigns/:id',rejectRetiredLegacyRoutes(f.authority)); app.delete('/api/campaigns/:id',(_req,res)=>{ legacyDeletes++; res.json({ ok:true }); });
    expect((await request(app).delete('/api/campaigns/source')).body.code).toBe('canonical-lifecycle-service-required');
    expect(legacyDeletes).toBe(0); expect(()=>f.authority.readStory('source')).toThrow('candidate-authority-unavailable');
    expect(f.authority.campaignMetadata()).toMatchObject([{ id:'source',legacyMetadata:true,canonicalStorage:f.authority.resolve('source').storage }]);
    for(const [file,bytes] of f.sources) expect(fs.readFileSync(file)).toEqual(bytes);
});

it('reports ambiguous health as a blocker and preserves all source bytes',async()=>{
    const f=fixture(),lifecycle=f.lifecycle(),requestId=randomUUID(),file=path.join(f.root,'campaigns/source.state.json');
    const bytes=Buffer.from(JSON.stringify({ context:{ characterProfileData:{ hp:{ current:10,max:10 } } },messages:[] })); fs.writeFileSync(file,bytes);
    await expect(lifecycle.preview('source',{ requestId })).rejects.toThrow('health-without-explicit-pc');
    expect(lifecycle.status('source',{ requestId })).toMatchObject({ phase:'blocked',report:{ status:'blocked',blockers:[{ code:'health-without-explicit-pc' }] } });
    expect(fs.readFileSync(file)).toEqual(bytes); expect(f.authority.resolve('source').adopted).toBe(false);
});

it('runs a native isolated restore with original paths denied while the server retains its lifetime lease',async()=>{
    const f=fixture(),lifecycle=f.lifecycle(),requestId=randomUUID(),preview=await lifecycle.preview('source',{ requestId });
    await lifecycle.publish('source',{ requestId,previewDigest:preview.report.digest }); f.authority.close();
    const freeze=createCampaignFreeze({ dataRoot:f.root }),frozen=freeze.prepare('source');
    await freeze.seal('source',{ token:frozen.token,verifyResolved:()=>{} });
    const runtime=createAuthorityRouter({ dataRoot:f.root,recoveryFence:(id,token)=>freeze.assertFrozen(id,token) }); cleanup.push(()=>runtime.close());
    const backup=await runtime.backupGeneration('source',{ destination:path.join(f.root,'proof-artifact'),freezeToken:frozen.token });
    const result=await proveLiveRecoveryArtifact({ backup:backup.backup,unavailableRoots:[f.root],forbiddenRoots:[process.cwd()] }).catch(error=>{ throw new Error(error.detail ?? error.message,{ cause:error }); });
    cleanup.push(()=>{
        if(path.dirname(result.workspace)!==path.resolve(os.tmpdir()) || !path.basename(result.workspace).startsWith('phase4-isolated-proof-')) throw new Error('unsafe-proof-cleanup');
        fs.rmSync(result.workspace,{ recursive:true,force:true });
    });
    expect(result.proof).toMatchObject({ status:'verified',artifactDigest:backup.artifactDigest,sourceIsolation:{ method:'node-permission-process-v1',deniedRoots:1 } });
    expect(result.proof.productionRuntime).toMatchObject({ format:'production-router-recovery-v1',status:'verified-closed-gameplay',stage:'shadow',gate:'candidate',selection:'legacy',mutationAuthority:false,rejection:'candidate-authority-unavailable' });
    expect(()=>acquireLease(f.root,'offline-snapshot')).toThrow('lease-busy');
    for(const [file,bytes] of f.sources) expect(fs.readFileSync(file)).toEqual(bytes);
    expect(runtime.resolve('source')).toMatchObject({ selection:'legacy',firstWrite:false });
},30000);

it('drains both sessions, refreshes an unrecorded save and seals a fresh final source without opening gameplay',async()=>{
    const f=fixture(),lifecycle=f.lifecycle(),requestId=randomUUID(),preview=await lifecycle.preview('source',{ requestId });
    await lifecycle.publish('source',{ requestId,previewDigest:preview.report.digest });
    const source=path.join(f.root,'campaigns/source.state.json'),changed=Buffer.from(JSON.stringify({ context:{ worldDay:3 },messages:[] })); fs.writeFileSync(source,changed);
    expect(f.authority.observeShadow('source').ready).toBe(false);
    f.freeze.register('source','renderer-one'); f.freeze.register('source','renderer-two'); const frozen=f.freeze.prepare('source');
    f.freeze.acknowledge('source',{ session:'renderer-one',token:frozen.token,drained:true });
    await expect(lifecycle.prepare('source',{ requestId,freezeToken:frozen.token })).rejects.toThrow('renderer-drain-required');
    f.freeze.acknowledge('source',{ session:'renderer-two',token:frozen.token,drained:true });
    const prepared=await lifecycle.prepare('source',{ requestId,freezeToken:frozen.token });
    expect(prepared).toMatchObject({ phase:'prepared',authority:{ selection:'legacy',stage:'shadow',firstWrite:false },final:{ freezeToken:frozen.token } });
    expect(f.authority.observeShadow('source').ready).toBe(true);
    expect(fs.readFileSync(source)).toEqual(changed);
    expect(JSON.parse(fs.readFileSync(path.join(prepared.final.snapshot,'manifest.json'),'utf8')).policy).toBe('host-frozen.v1');
    expect((await lifecycle.prepare('source',{ requestId,freezeToken:frozen.token })).final.manifest).toBe(prepared.final.manifest);
    f.freeze.cancel('source',{ token:frozen.token });
    await expect(lifecycle.prepare('source',{ requestId,freezeToken:frozen.token })).rejects.toThrow('campaign-freeze-fence-conflict');
});

it('performs host conversion with both native restore proofs and latches only the first actual SQL core mutation',async()=>{
    const f=fixture(()=>{},true),lifecycle=f.lifecycle(),requestId=randomUUID(),preview=await lifecycle.preview('source',{ requestId });
    await lifecycle.publish('source',{ requestId,previewDigest:preview.report.digest });
    f.freeze.register('source','renderer'); const frozen=f.freeze.prepare('source'); f.freeze.acknowledge('source',{ session:'renderer',token:frozen.token,drained:true });
    await lifecycle.prepare('source',{ requestId,freezeToken:frozen.token });
    const converted=await lifecycle.convert('source',{ requestId,freezeToken:frozen.token });
    expect(converted).toMatchObject({ phase:'ready',authority:{ selection:'sqlite',stage:'sqlite',gate:'ready',epoch:2,firstWrite:false } });
    const preparedBinding=JSON.parse(fs.readFileSync(path.join(f.root,'authority/campaign-operations/source',requestId,'operation.json'),'utf8')).binding;
    expect(converted.authority.storage.generation).not.toBe(preparedBinding.generation);
    const entry=createStorageCatalog(f.root).inspect('source'),db=openLiveCampaignDb({ file:entry.dbFile,mode:'inspect-readonly' });
    try { expect(db.prepare('SELECT sum(first_write) n FROM domain_authority').get().n).toBe(0); expect(db.prepare('SELECT count(*) n FROM core_transitions WHERE action=?').get('commit-cutover').n).toBe(1); }
    finally { db.close(); }
    expect(f.authority.hydrate('source').state.context.worldDay).toBe(1);
    const epoch=f.freeze.inspect('source').epoch,state=f.authority.hydrate('source').state,run=action=>f.freeze.withRequest({ campaign:'source',session:'renderer',epoch,category:'save' },action);
    await run(()=>f.authority.saveState('source',{ requestId:randomUUID(),state:{ ...state,messages:[{ id:'user',role:'user',content:'Open the door.',timestamp:1 },{ id:'assistant',role:'assistant',content:'',timestamp:2 }] } },f.authority.stateToken('source')));
    expect(f.authority.resolve('source').firstWrite).toBe(false);
    const beforeStory=await run(()=>f.authority.backupCurrent('source',{ label:'Before displaced Story acceptance' }));
    const begun=await run(()=>f.authority.transitionDraft('source',{ action:'begin',transitionId:randomUUID(),kind:'initial',profileId:'constrained-local-v1',sourceMessageId:'user',assistantMessageId:'assistant',archivedUserText:'Open the door.' },entry.binding));
    expect(f.authority.resolve('source')).toMatchObject({ stage:'retired',firstWrite:true });
    const text='  Exact converted Story 雪.\n',finished=await run(()=>f.authority.transitionDraft('source',{ action:'finish',transitionId:randomUUID(),setId:begun.document.activeSetId,attemptId:begun.attempt.id,status:'completed',text,expectedVersion:begun.version },entry.binding));
    const candidate=canonicalAcceptanceCandidate(finished.document.sets.find(row=>row.id===finished.document.activeSetId),text),storage=Object.fromEntries(['campaignId','incarnation','generation','nonce'].map(key=>[key,entry.binding[key]]));
    const coordinator=createAcceptanceCoordinator({ directory:path.join(f.root,'campaigns'),authorityDirectory:path.join(f.root,'authority'),authorityRouter:f.authority });
    const prepared=await run(()=>coordinator.preflight('source',candidate,storage)),accepted=await run(()=>coordinator.commit('source',{ ticketId:prepared.ticketId,command:prepared.command,bundle:{ groups:['stakes','prologue','pressure','location','agency','repression','bookkeeping','travel','compute'],contextPatch:{ playerCharacter:{ id:'player',name:'Player',condition:'healthy' },characterProfileData:{ name:'Player',hp:{ current:10,max:10 } } } } }));
    await run(()=>coordinator.acknowledge('source',accepted.logicalKey,accepted.outcome.head));
    expect((await f.reopen().resume('source',{ requestId,freezeToken:frozen.token })).phase).toBe('ready');
    expect(f.authority.readStory('source').rows.at(-1)).toMatchObject({ text,hash:candidate.hash });
    expect(f.authority.hydrate('source').state.context.characterProfileData.hp).toEqual({ current:10,max:10 });
    expect(await run(()=>createAcceptanceCoordinator({ directory:path.join(f.root,'campaigns'),authorityDirectory:path.join(f.root,'authority'),authorityRouter:f.authority }).preflight('source',candidate,{ nonce:'stale' }))).toMatchObject({ status:'duplicate',outcome:accepted.outcome });
    const drain=f.freeze.prepare('source'); f.freeze.acknowledge('source',{ session:'renderer',token:drain.token,drained:true });
    await f.freeze.seal('source',{ token:drain.token,verifyResolved:()=>f.authority.assertQuiescent('source') });
    await createGenerationRestore({ dataRoot:f.root,lifetimeLease:f.lease,authority:f.authority,freeze:f.freeze }).restore('source',{ timestamp:beforeStory.timestamp,requestId:randomUUID(),freezeToken:drain.token });
    f.reopen();
    const replay=createAcceptanceCoordinator({ directory:path.join(f.root,'campaigns'),authorityDirectory:path.join(f.root,'authority'),authorityRouter:f.authority });
    expect(f.authority.readStory('source').rows).toEqual([]);
    expect(await replay.preflight('source',candidate,{ nonce:'old-generation' })).toMatchObject({ status:'duplicate',outcome:accepted.outcome });
    expect(await replay.recover('source',accepted.logicalKey)).toMatchObject({ status:'duplicate',outcome:accepted.outcome });
    const bundle={ groups:['stakes','prologue','pressure','location','agency','repression','bookkeeping','travel','compute'],contextPatch:{ playerCharacter:{ id:'player',name:'Player',condition:'healthy' },characterProfileData:{ name:'Player',hp:{ current:10,max:10 } } } };
    expect(await replay.commit('source',{ command:prepared.command,bundle })).toMatchObject({ status:'duplicate',outcome:accepted.outcome });
    await expect(replay.commit('source',{ command:prepared.command,bundle:{ ...bundle,contextPatch:{} } })).rejects.toThrow('idempotency-key-reused');
    expect(await replay.acknowledge('source',accepted.logicalKey,accepted.outcome.head)).toEqual(accepted.outcome);
    await expect(replay.publication('source',accepted.logicalKey)).rejects.toThrow('publication-not-current');
    expect(f.authority.readStory('source').rows).toEqual([]);
    expect(f.authority.resolve('source')).toMatchObject({ stage:'retired',gate:'ready',firstWrite:true });
    f.authority.assertQuiescent('source');
    for(const [file,bytes] of f.sources) expect(fs.readFileSync(file)).toEqual(bytes);
},30000);

it('re-enters shadow after an initial abort using the original legacy owner and retained canonical identity',async()=>{
    const f=fixture(()=>{},true),lifecycle=f.lifecycle(),requestId=randomUUID(),preview=await lifecycle.preview('source',{ requestId });
    await lifecycle.publish('source',{ requestId,previewDigest:preview.report.digest });
    const binding=f.authority.resolve('source').storage,abort=f.freeze.prepare('source');
    await lifecycle.abort('source',{ requestId,freezeToken:abort.token });
    const next=randomUUID(),frozen=f.freeze.prepare('source');
    const result=await lifecycle.reshadow('source',{ requestId:next,freezeToken:frozen.token });
    expect(result).toMatchObject({ phase:'published',report:{ status:'verified',identity:'retained-canonical-map' },authority:{ stage:'shadow',legacyAdapter:false,epoch:1,firstWrite:false,storage:binding } });
    expect(()=>f.authority.readStory('source')).toThrow('candidate-authority-unavailable');
    const final=f.freeze.prepare('source'); await lifecycle.prepare('source',{ requestId:next,freezeToken:final.token });
    expect((await lifecycle.convert('source',{ requestId:next,freezeToken:final.token })).authority).toMatchObject({ stage:'sqlite',epoch:2,firstWrite:false });
    for(const [file,bytes] of f.sources) expect(fs.readFileSync(file)).toEqual(bytes);
},30000);

for(const point of ['sql-preparation-returned','cutover-control-prepared','pre-cutover-artifact-published','pre-cutover-restore-proved','cutover-generation-staged','sql-cutover-returned','whole-core-cutover-committed','cutover-generation-published','cutover-artifact-published','cutover-restore-proved','sql-readiness-returned','sql-readiness-opened','cutover-freeze-released']) it(`resumes host conversion at ${point} with one cutover and no bootstrap latch`,async()=>{
    let armed=true;
    const f=fixture(stage=>{ if(armed && stage===point) { armed=false; throw new Error('synthetic-cutover-interruption'); } },true),lifecycle=f.lifecycle(),requestId=randomUUID(),preview=await lifecycle.preview('source',{ requestId });
    await lifecycle.publish('source',{ requestId,previewDigest:preview.report.digest });
    const frozen=f.freeze.prepare('source'); await lifecycle.prepare('source',{ requestId,freezeToken:frozen.token });
    await expect(lifecycle.convert('source',{ requestId,freezeToken:frozen.token })).rejects.toThrow('synthetic-cutover-interruption');
    const resumed=await f.reopen().resume('source',{ requestId,freezeToken:frozen.token });
    expect(resumed).toMatchObject({ phase:'ready',authority:{ stage:'sqlite',gate:'ready',firstWrite:false,epoch:2 } });
    const entry=createStorageCatalog(f.root).inspect('source'),db=openLiveCampaignDb({ file:entry.dbFile,mode:'inspect-readonly' });
    try {
        expect(db.prepare('SELECT count(*) n FROM core_transitions WHERE action=?').get('commit-cutover').n).toBe(1);
        expect(db.prepare('SELECT sum(first_write) n FROM domain_authority').get().n).toBe(0);
    } finally { db.close(); }
    for(const [file,bytes] of f.sources) expect(fs.readFileSync(file)).toEqual(bytes);
},30000);

for(const fault of ['missing-readiness','corrupt-readiness','missing-adoption-source','missing-adoption-decision','missing-db','missing-catalog','missing-portable','mismatched-nonce']) it(`closes converted startup for ${fault} without recreating SQL or selecting legacy`,async()=>{
    const f=fixture(()=>{},true),lifecycle=f.lifecycle(),requestId=randomUUID(),preview=await lifecycle.preview('source',{ requestId });
    await lifecycle.publish('source',{ requestId,previewDigest:preview.report.digest }); const frozen=f.freeze.prepare('source');
    await lifecycle.prepare('source',{ requestId,freezeToken:frozen.token }); await lifecycle.convert('source',{ requestId,freezeToken:frozen.token });
    const entry=createStorageCatalog(f.root).inspect('source'),generation=path.dirname(entry.dbFile),portable=path.join(f.root,'live-campaigns',entry.binding.rootKey,'campaign.json');
    f.authority.close();
    if(fault==='missing-readiness') fs.renameSync(path.join(generation,'evidence/readiness.json'),path.join(generation,'readiness.unavailable'));
    if(fault==='corrupt-readiness') fs.writeFileSync(path.join(generation,'evidence/readiness.json'),'{"format":"forged-readiness"}');
    if(fault==='missing-adoption-source') fs.renameSync(path.join(generation,'evidence/initial'),path.join(generation,'initial.unavailable'));
    if(fault==='missing-adoption-decision') {
        const db=openLiveCampaignDb({ file:entry.dbFile,mode:'open-live',binding:entry.binding });
        try { db.prepare("DELETE FROM adoption_decisions WHERE id='legacy-head-binding'").run(); } finally { db.close(); }
    }
    if(fault==='missing-db') fs.renameSync(entry.dbFile,entry.dbFile+'.unavailable');
    if(fault==='missing-catalog') fs.renameSync(path.join(f.root,'authority/storage-bindings.json'),path.join(f.root,'authority/storage-bindings.unavailable'));
    if(fault==='missing-portable') fs.renameSync(portable,portable+'.unavailable');
    if(fault==='mismatched-nonce') { const body=JSON.parse(fs.readFileSync(portable,'utf8')); fs.writeFileSync(portable,JSON.stringify({ ...body,nonce:'different-nonce' })); }
    expect(()=>f.authority.resolve('source')).toThrow();
    expect(()=>f.authority.hydrate('source')).toThrow();
    if(fault==='missing-db') expect(fs.existsSync(entry.dbFile)).toBe(false);
    for(const [file,bytes] of f.sources) expect(fs.readFileSync(file)).toEqual(bytes);
},30000);

for(const point of ['sql-preparation-returned','pre-cutover-artifact-published','pre-cutover-restore-proved','cutover-generation-staged','sql-cutover-returned','whole-core-cutover-committed','cutover-generation-published','cutover-artifact-published','cutover-restore-proved','sql-readiness-returned','sql-readiness-opened']) it(`renews a restarted host fence at ${point} only after both renderer drains and fresh source proof`,async()=>{
    let armed=true;
    const f=fixture(stage=>{ if(armed && stage===point) { armed=false; throw new Error('host-stopped'); } },true),requestId=randomUUID(),lifecycle=f.lifecycle();
    const preview=await lifecycle.preview('source',{ requestId }); await lifecycle.publish('source',{ requestId,previewDigest:preview.report.digest });
    f.freeze.register('source','first'); f.freeze.register('source','second'); const original=f.freeze.prepare('source');
    for(const session of ['first','second']) f.freeze.acknowledge('source',{ session,token:original.token,drained:true });
    await lifecycle.prepare('source',{ requestId,freezeToken:original.token });
    await expect(lifecycle.convert('source',{ requestId,freezeToken:original.token })).rejects.toThrow('host-stopped');
    const restarted=f.reopen({ reboot:true }); expect(f.freeze.inspect('source').resumeRequired).toBe(true);
    await expect(restarted.resume('source',{ requestId,freezeToken:original.token })).rejects.toThrow('campaign-freeze-fence-conflict');
    const resumed=f.freeze.resume('source',{ token:original.token,expectedEpoch:original.epoch });
    f.freeze.register('source','first'); f.freeze.register('source','second');
    f.freeze.acknowledge('source',{ session:'first',token:resumed.token,drained:true });
    await expect(restarted.resume('source',{ requestId,freezeToken:resumed.token })).rejects.toThrow('renderer-drain-required');
    f.freeze.acknowledge('source',{ session:'second',token:resumed.token,drained:true });
    const ready=await restarted.resume('source',{ requestId,freezeToken:resumed.token });
    expect(ready).toMatchObject({ phase:'ready',authority:{ stage:'sqlite',gate:'ready',firstWrite:false,epoch:2 } });
    const receipt=JSON.parse(fs.readFileSync(path.join(f.root,'authority/campaign-operations/source',requestId,'operation.json'),'utf8'));
    expect(receipt.final.resumptions).toHaveLength(1); expect(receipt.final.resumeManifest).not.toBe(receipt.final.manifest);
    expect(receipt.final.resumeManifest).toBe(receipt.final.resumptions[0].manifest);
    for(const [file,bytes] of f.sources) expect(fs.readFileSync(file)).toEqual(bytes);
},30000);

it('rejects changed final source after restart and survives another restart during fence renewal',async()=>{
    let stop='cutover-restore-proved';
    const f=fixture(point=>{ if(point===stop) { stop=null; throw new Error('host-stopped'); } },true),requestId=randomUUID(),lifecycle=f.lifecycle();
    const preview=await lifecycle.preview('source',{ requestId }); await lifecycle.publish('source',{ requestId,previewDigest:preview.report.digest });
    const original=f.freeze.prepare('source'); await lifecycle.prepare('source',{ requestId,freezeToken:original.token });
    await expect(lifecycle.convert('source',{ requestId,freezeToken:original.token })).rejects.toThrow('host-stopped');
    const restarted=f.reopen({ reboot:true }),resumed=f.freeze.resume('source',{ token:original.token,expectedEpoch:original.epoch });
    const file=path.join(f.root,'campaigns/source.state.json'),bytes=fs.readFileSync(file); fs.writeFileSync(file,JSON.stringify({ context:{ worldDay:99 },messages:[] }));
    await expect(restarted.resume('source',{ requestId,freezeToken:resumed.token })).rejects.toThrow('cutover-final-source-moved');
    expect(f.freeze.inspect('source').phase).toBe('draining'); fs.writeFileSync(file,bytes);
    stop='conversion-fence-renewed'; await expect(restarted.resume('source',{ requestId,freezeToken:resumed.token })).rejects.toThrow('host-stopped');
    expect(f.freeze.inspect('source').phase).toBe('frozen');
    const again=f.reopen({ reboot:true }),next=f.freeze.resume('source',{ token:resumed.token,expectedEpoch:resumed.epoch });
    const ready=await again.resume('source',{ requestId,freezeToken:next.token }); expect(ready.authority.firstWrite).toBe(false); expect(ready.phase).toBe('ready');
    const receipt=JSON.parse(fs.readFileSync(path.join(f.root,'authority/campaign-operations/source',requestId,'operation.json'),'utf8'));
    expect(receipt.final.resumptions).toHaveLength(2);
    for(const [source,originalBytes] of f.sources) expect(fs.readFileSync(source)).toEqual(originalBytes);
},30000);

it('restores an older SQL backup through mounted production lifecycle while retaining the first-write latch and displaced consumed commands',async()=>{
    const f=fixture(()=>{},true),lifecycle=f.lifecycle(),requestId=randomUUID(),preview=await lifecycle.preview('source',{ requestId });
    await lifecycle.publish('source',{ requestId,previewDigest:preview.report.digest });
    const conversion=f.freeze.prepare('source'); await lifecycle.prepare('source',{ requestId,freezeToken:conversion.token }); await lifecycle.convert('source',{ requestId,freezeToken:conversion.token });
    f.freeze.register('source','renderer');
    const user=action=>f.freeze.withRequest({ campaign:'source',session:'renderer',epoch:f.freeze.read('source').epoch,category:'save' },action);
    const imageDirectory=path.join(f.root,'campaigns/source/scene-images'),imageReference='/assets/campaigns/source/scene-images/restored.png',snapshotImage=Buffer.from('exact snapshot image bytes');
    fs.mkdirSync(imageDirectory,{ recursive:true }); fs.writeFileSync(path.join(imageDirectory,'restored.png'),snapshotImage);
    const imageState=f.authority.hydrate('source').state;
    await user(()=>f.authority.saveState('source',{ requestId:randomUUID(),state:{ ...imageState,context:{ ...imageState.context,worldNoteImage:imageReference } } },f.authority.stateToken('source')));
    const backup=await user(()=>f.authority.backupCurrent('source',{ label:'Before the first live write' }));
    fs.writeFileSync(path.join(imageDirectory,'restored.png'),'changed original image bytes');
    const oldBinding=f.authority.resolve('source').storage,consumed={ requestId:randomUUID(),family:'npcs',value:[{ id:'later',name:'Displaced actor' }] },oldToken=f.authority.stateToken('source');
    await user(()=>f.authority.saveCollection('source',consumed,oldToken)); expect(f.authority.resolve('source').firstWrite).toBe(true);
    const stale=f.authority.stateToken('source'),drain=f.freeze.prepare('source'); f.freeze.acknowledge('source',{ session:'renderer',token:drain.token,drained:true });
    await f.freeze.seal('source',{ token:drain.token,verifyResolved:()=>f.authority.assertQuiescent('source') });
    const restore=createGenerationRestore({ dataRoot:f.root,lifetimeLease:f.lease,authority:f.authority,freeze:f.freeze });
    const app=express(); app.use(express.json()); app.use(createCanonicalRestoreRoutes({ authority:f.authority,lifecycle:restore })); app.use(createCanonicalAuthorityRoutes(f.authority)); app.use(createCampaignAssetsRouter({ authority:f.authority }));
    const invalidRestore={ requestId:randomUUID(),freezeToken:drain.token,storage:{ ...oldBinding,nonce:'stale' } };
    expect((await request(app).post('/api/campaigns/source/backups/'+backup.timestamp+'/restore').send(invalidRestore)).body.code).toBe('restore-storage-currentness-conflict');
    expect((await request(app).post('/api/campaigns/source/backups/'+backup.timestamp+'/restore').send({ requestId:randomUUID(),freezeToken:drain.token })).body.code).toBe('invalid-generation-restore-request');
    const restoreId=randomUUID(),response=await request(app).post('/api/campaigns/source/backups/'+backup.timestamp+'/restore').send({ requestId:restoreId,freezeToken:drain.token,storage:oldBinding });
    expect(response.status,JSON.stringify(response.body)).toBe(200); expect(response.body.operation).toMatchObject({ stage:'ready',firstWrite:true });
    const current=f.authority.resolve('source'); expect(current).toMatchObject({ stage:'retired',gate:'ready',firstWrite:true });
    expect(f.authority.readAsset('source',imageReference).bytes).toEqual(snapshotImage);
    expect(fs.readFileSync(path.join(imageDirectory,'restored.png'),'utf8')).toBe('changed original image bytes');
    fs.renameSync(imageDirectory,imageDirectory+'.unavailable');
    expect((await request(app).get(imageReference)).body).toEqual(snapshotImage);
    const assetQuery=new URLSearchParams({ reference:imageReference,generation:current.storage.generation,nonce:current.storage.nonce });
    expect((await request(app).get('/api/campaigns/source/assets?'+assetQuery)).body).toEqual(snapshotImage);
    assetQuery.set('generation',oldBinding.generation); expect((await request(app).get('/api/campaigns/source/assets?'+assetQuery)).body.code).toBe('stale-storage-currentness');
    const nextBackup=await user(()=>f.authority.backupCurrent('source',{ label:'Restored assets with original image paths unavailable' }));
    expect(verifyLiveBackup(path.join(f.root,'backups/canonical',current.storage.incarnation,nextBackup.artifactKey)).members.some(row=>row.path==='objects/'+hash(snapshotImage))).toBe(true);
    expect(current.storage.generation).not.toBe(oldBinding.generation); expect(current.storage.nonce).not.toBe(oldBinding.nonce); expect(current.epoch).toBeGreaterThan(stale.coreVersion?.epoch ?? 2);
    expect(f.authority.readFamily('source','npcs')).toEqual([]);
    expect((await user(()=>f.authority.saveCollection('source',consumed,oldToken))).status).toBe('duplicate'); expect(f.authority.readFamily('source','npcs')).toEqual([]);
    await expect(user(()=>f.authority.saveCollection('source',{ ...consumed,requestId:randomUUID() },stale))).rejects.toThrow('canonical-state-version-conflict');
    expect(fs.existsSync(path.join(f.root,'live-campaigns',createStorageCatalog(f.root).inspect('source').binding.rootKey,'generations',oldBinding.generation,'campaign.sqlite'))).toBe(true);
    f.reopen(); expect(f.authority.resolve('source')).toMatchObject({ stage:'retired',gate:'ready',firstWrite:true });
    const restoredDb=openLiveCampaignDb({ file:createStorageCatalog(f.root).inspect('source').dbFile,mode:'inspect-readonly' });
    try { expect(restoredDb.prepare("SELECT count(*) n FROM core_transitions WHERE action='retire'").get().n).toBe(1); } finally { restoredDb.close(); }
    const operation=JSON.parse(fs.readFileSync(path.join(f.root,'authority/restore-operations/source',restoreId,'operation.json'),'utf8'));
    cleanup.push(()=>{ for(const workspace of [operation.preWorkspace,operation.restoreWorkspace]) { if(path.dirname(workspace)!==path.resolve(os.tmpdir()) || !path.basename(workspace).startsWith('phase4-isolated-proof-')) throw new Error('unsafe-proof-cleanup'); fs.rmSync(workspace,{ recursive:true,force:true }); } });
    for(const [file,bytes] of f.sources) expect(fs.readFileSync(file)).toEqual(bytes);
},30000);

for(const [point,reboot] of [
    ['restore-intent-published',false],['restore-pre-proof',false],['restore-stage-generation',true],['restore-merge-control',true],['restore-sql-committed',true],
    ['restore-publish-generation',false],['restore-generation-backup',true],['restore-generation-proof',false],['restore-open-readiness',true],
    ['restore-sql-readiness-returned',true],['restore-release-freeze',false],['restore-freeze-released',true],
]) it(`resumes generation restore at ${point} with host restart=${reboot} without reapplying SQL or latching`,async()=>{
    const f=fixture(()=>{},true),lifecycle=f.lifecycle(),requestId=randomUUID(),preview=await lifecycle.preview('source',{ requestId });
    await lifecycle.publish('source',{ requestId,previewDigest:preview.report.digest }); const conversion=f.freeze.prepare('source');
    await lifecycle.prepare('source',{ requestId,freezeToken:conversion.token }); await lifecycle.convert('source',{ requestId,freezeToken:conversion.token });
    f.freeze.register('source','first'); f.freeze.register('source','second');
    const backup=await f.freeze.withRequest({ campaign:'source',session:'first',epoch:f.freeze.read('source').epoch,category:'backup' },()=>f.authority.backupCurrent('source',{ label:'Restore interruption' }));
    const drain=f.freeze.prepare('source'); for(const session of ['first','second']) f.freeze.acknowledge('source',{ session,token:drain.token,drained:true });
    await f.freeze.seal('source',{ token:drain.token,verifyResolved:()=>f.authority.assertQuiescent('source') });
    let armed=true;
    const make=()=>createGenerationRestore({ dataRoot:f.root,lifetimeLease:f.lease,authority:f.authority,freeze:f.freeze,boundary:stage=>{ if(armed && stage===point) { armed=false; throw new Error('restore-stopped'); } } });
    const input={ requestId:randomUUID(),timestamp:backup.timestamp,freezeToken:drain.token,storage:f.authority.resolve('source').storage };
    await expect(make().restore('source',input)).rejects.toThrow('restore-stopped');
    f.reopen({ reboot });
    if(reboot && f.freeze.inspect('source').phase!=='open') {
        await expect(make().restore('source',input)).rejects.toThrow('campaign-freeze-fence-conflict');
        const resumed=f.freeze.resume('source',{ token:drain.token,expectedEpoch:drain.epoch }); input.freezeToken=resumed.token;
        for(const session of ['first','second']) f.freeze.register('source',session);
        f.freeze.acknowledge('source',{ session:'first',token:resumed.token,drained:true });
        await expect(make().restore('source',input)).rejects.toThrow('renderer-drain-required');
        f.freeze.acknowledge('source',{ session:'second',token:resumed.token,drained:true });
    }
    const app=express(); app.use(express.json()); app.use(createCanonicalRestoreRoutes({ authority:f.authority,lifecycle:make() }));
    const result=await request(app).post('/api/campaigns/source/authority/restore/resume').send(input);
    expect(result.status,JSON.stringify(result.body)).toBe(200); expect(result.body).toMatchObject({ stage:'ready',firstWrite:false });
    expect(f.authority.resolve('source')).toMatchObject({ stage:'sqlite',gate:'ready',firstWrite:false });
    const db=openLiveCampaignDb({ file:createStorageCatalog(f.root).inspect('source').dbFile,mode:'inspect-readonly' });
    try { expect(db.prepare("SELECT count(*) n FROM core_transitions WHERE action='snapshot-restore'").get().n).toBe(1); } finally { db.close(); }
    for(const [file,bytes] of f.sources) expect(fs.readFileSync(file)).toEqual(bytes);
},30000);

it('rolls back a mounted prewrite campaign using frozen legacy core, current noncore edits and retained SQL outcome authority',async()=>{
    const f=fixture(()=>{},true),stateFile=path.join(f.root,'campaigns/source.state.json');
    const initial={ context:{ playerCharacter:{ id:'pc',name:'Player',condition:'healthy' },characterProfileData:{ name:'Player',hp:{ current:8,max:10 },mp:2 },worldDay:1 },messages:[] };
    fs.writeFileSync(stateFile,JSON.stringify(initial)); f.sources.set(stateFile,fs.readFileSync(stateFile));
    const lifecycle=f.lifecycle(),requestId=randomUUID(),preview=await lifecycle.preview('source',{ requestId }); await lifecycle.publish('source',{ requestId,previewDigest:preview.report.digest });
    const conversion=f.freeze.prepare('source'); await lifecycle.prepare('source',{ requestId,freezeToken:conversion.token }); await lifecycle.convert('source',{ requestId,freezeToken:conversion.token });
    f.freeze.register('source','renderer'); const user=action=>f.freeze.withRequest({ campaign:'source',session:'renderer',epoch:f.freeze.read('source').epoch,category:'save' },action);
    const oldToken=f.authority.stateToken('source'),before=f.authority.hydrate('source').state,noncore={ requestId:randomUUID(),state:{ ...before,context:{ ...before.context,worldDay:7,characterProfileData:{ ...before.context.characterProfileData,mp:9 } } } };
    await user(()=>f.authority.saveState('source',noncore,oldToken)); expect(f.authority.resolve('source').firstWrite).toBe(false);
    const narratorView=f.authority.readNarrator('source'),narratorRequest={ requestId:randomUUID(),expectedContentVersion:0,expectedScopeVersion:0,operation:{ type:'SetNarratorProfile',text:'Retained narrator voice.',classification:'narrator-guidance',confirmedNonFictional:true } };
    const narratorOutcome=await user(()=>f.authority.commandNarrator('source',narratorRequest,narratorView.source.storage));
    expect(f.authority.resolve('source').firstWrite).toBe(false);
    const frozen=f.freeze.prepare('source'); f.freeze.acknowledge('source',{ session:'renderer',token:frozen.token,drained:true }); await f.freeze.seal('source',{ token:frozen.token,verifyResolved:()=>f.authority.assertQuiescent('source') });
    const rollback=createGenerationRollback({ dataRoot:f.root,lifetimeLease:f.lease,authority:f.authority,freeze:f.freeze }),app=express(); app.use(express.json()); app.use(createCanonicalRollbackRoutes(rollback));
    const rollbackId=randomUUID(),response=await request(app).post('/api/campaigns/source/authority/rollback').send({ requestId:rollbackId,freezeToken:frozen.token });
    expect(response.status,JSON.stringify(response.body)).toBe(200); expect(response.body).toMatchObject({ stage:'ready',firstWrite:false });
    const recovery=JSON.parse(fs.readFileSync(path.join(f.root,'authority/rollback-operations/source',rollbackId,'operation.json'),'utf8'));
    expect(recovery.preProof.productionRuntime).toMatchObject({ status:'verified-playable-reads',stage:'sqlite',gate:'ready',selection:'sqlite',storyLimit:25,mutationAuthority:false });
    expect(recovery.legacyProof.productionRuntime).toMatchObject({ status:'verified-closed-gameplay',stage:'legacy',gate:'recovery',selection:'legacy',mutationAuthority:false });
    expect(f.authority.resolve('source')).toMatchObject({ selection:'legacy',stage:'legacy',legacyAdapter:true,gate:'ready',epoch:3,firstWrite:false });
    expect(f.authority.readNarrator('source')).toMatchObject({ available:false,reason:'canonical-resumption-required',source:{ owner:'sqlite.narrator' } });
    expect((await user(()=>f.authority.commandNarrator('source',narratorRequest,{ nonce:'old' }))).value).toEqual(narratorOutcome.value);
    expect(f.authority.hydrate('source').state.context).toMatchObject({ worldDay:7,characterProfileData:{ hp:{ current:8,max:10 },mp:9 },playerCharacter:{ id:'pc',name:'Player' } });
    expect((await user(()=>f.authority.saveState('source',noncore,oldToken))).status).toBe('duplicate');
    const current=f.authority.hydrate('source').state;
    await user(()=>f.authority.saveState('source',{ requestId:randomUUID(),state:{ ...current,messages:[{ id:'next-user',role:'user',content:'Continue.',timestamp:1 },{ id:'next-assistant',role:'assistant',content:'',timestamp:2 }] } },f.authority.stateToken('source')));
    const begun=await user(()=>f.authority.transitionDraft('source',{ action:'begin',transitionId:randomUUID(),kind:'initial',profileId:'constrained-local-v1',sourceMessageId:'next-user',assistantMessageId:'next-assistant',archivedUserText:'Continue.' },f.authority.stateToken('source')));
    const finished=await user(()=>f.authority.transitionDraft('source',{ action:'finish',transitionId:randomUUID(),setId:begun.document.activeSetId,attemptId:begun.attempt.id,status:'completed',text:'Exact legacy Story after rollback.',expectedVersion:begun.version },f.authority.stateToken('source')));
    const set=finished.document.sets.find(row=>row.id===finished.document.activeSetId),revision=set.revisions.find(row=>row.id===set.selectedRevisionId),working=f.authority.hydrate('source').state;
    await user(()=>f.authority.saveState('source',{ requestId:randomUUID(),state:{ ...working,messages:working.messages.map(row=>row.id==='next-assistant'?{ ...row,content:revision.text,draftSetId:set.id,selectedRevisionId:set.selectedRevisionId,displayedRevisionId:set.displayedRevisionId,draftHash:revision.hash,draftStatus:set.state,pendingCommit:true }:row) } },f.authority.stateToken('source')));
    const coordinator=createAcceptanceCoordinator({ directory:path.join(f.root,'campaigns'),authorityRouter:f.authority }),candidate=acceptanceCandidate(set,revision.text),prepared=await user(()=>coordinator.preflight('source',candidate,f.authority.stateToken('source').storageToken));
    expect(prepared.command.expectedFormatEpoch).toBe(3);
    const accepted=await user(()=>coordinator.commit('source',{ ticketId:prepared.ticketId,command:prepared.command,bundle:{ groups:['stakes','prologue','pressure','location','agency','repression','bookkeeping','travel','compute'] } }));
    await user(()=>coordinator.acknowledge('source',accepted.logicalKey,accepted.outcome.head));
    expect(f.authority.readScenes('source',['001'])[0].content).toContain(revision.text);
    f.reopen(); expect((await createAcceptanceCoordinator({ directory:path.join(f.root,'campaigns'),authorityRouter:f.authority }).preflight('source',candidate,'stale')).outcome).toEqual(accepted.outcome);
    const entry=createStorageCatalog(f.root).inspect('source'),db=openLiveCampaignDb({ file:entry.dbFile,mode:'inspect-readonly' });
    try { expect(db.prepare('SELECT sum(first_write) n FROM domain_authority').get().n).toBe(0); expect(db.prepare('SELECT count(*) n FROM turns').get().n).toBe(0); expect(db.prepare("SELECT count(*) n FROM command_outcomes WHERE semantic_format='legacy-story-accept-v1'").get().n).toBe(1); } finally { db.close(); }
    const owner=f.authority.legacySourceOwner('source'),drain=f.freeze.prepare('source');
    f.freeze.acknowledge('source',{ session:'renderer',token:drain.token,drained:true }); await f.freeze.seal('source',{ token:drain.token,verifyResolved:()=>f.authority.assertQuiescent('source') });
    const options={ dataRoot:f.root,campaign:'source',artifactRoot:path.join(f.root,'canonical-snapshots'),artifactKey:randomUUID(),sourceOwner:owner };
    expect(()=>capturePersistedBytes({ ...options,sourceFiles:adoptedLegacySourceFiles(options) })).toThrow('host-source-adapter-fence-required');
    const captured=captureFrozenAdoptedLegacySource({ options,lifetimeLease:f.lease,freeze:f.freeze,freezeToken:drain.token,assertOwner:()=>expect(f.authority.legacySourceOwner('source')).toEqual(owner) });
    const source=sealedSources(path.join(options.artifactRoot,options.artifactKey,'snapshot'));
    expect(captured.manifest.hostFence).toMatchObject({ purpose:'adopted-legacy-typed-refresh',sourceOwner:owner,head:accepted.outcome.head });
    expect(source.documents.get('state').context).toMatchObject({ worldDay:7,characterProfileData:{ mp:9 } });
    expect(source.documents.get('acceptance').commands[0].outcome).toEqual(accepted.outcome);
    expect(validateLifecycleSources(suffix=>source.raw.get(suffix.slice(1).replace(/\.(json|md)$/,'')) ?? null).errors).toContain('original-command-provenance-conflict');
    expect(source.raw.get('archive').toString('utf8')).toContain(revision.text);
    expect(fs.existsSync(path.join(path.dirname(entry.dbFile),'legacy-owner/source.acceptance.json'))).toBe(false);
    const nextLifecycle=f.lifecycle(); let reshadowId=randomUUID(); app.use(createShadowLifecycleRoutes(nextLifecycle));
    const reshaded=await request(app).post('/api/campaigns/source/authority/reshadow').send({ requestId:reshadowId,freezeToken:drain.token });
    expect(reshaded.status,JSON.stringify(reshaded.body)).toBe(200); expect(reshaded.body).toMatchObject({ phase:'published',report:{ status:'verified',identity:'retained-canonical-map' } });
    expect(f.authority.resolve('source')).toMatchObject({ stage:'shadow',legacyAdapter:true,epoch:3,firstWrite:false });
    expect(()=>f.authority.readStory('source')).toThrow('candidate-authority-unavailable');
    expect(f.authority.readScenes('source',['001'])[0].content).toContain(revision.text);
    const abortDrain=f.freeze.prepare('source'); f.freeze.acknowledge('source',{ session:'renderer',token:abortDrain.token,drained:true });
    expect((await nextLifecycle.abort('source',{ requestId:reshadowId,freezeToken:abortDrain.token })).phase).toBe('aborted');
    expect(f.authority.resolve('source')).toMatchObject({ stage:'legacy',legacyAdapter:true,gate:'candidate',epoch:3,firstWrite:false });
    expect(createRecoveryStatus({ dataRoot:f.root,freeze:f.freeze }).inspect('source')).toMatchObject({ state:'adopted-legacy',gameplay:'adopted-legacy',control:{ epoch:3 },blockers:[] });
    const retryDrain=f.freeze.prepare('source'); f.freeze.acknowledge('source',{ session:'renderer',token:retryDrain.token,drained:true });
    reshadowId=randomUUID();
    expect((await nextLifecycle.reshadow('source',{ requestId:reshadowId,freezeToken:retryDrain.token })).report.status).toBe('verified');
    const finalDrain=f.freeze.prepare('source'); f.freeze.acknowledge('source',{ session:'renderer',token:finalDrain.token,drained:true });
    await nextLifecycle.prepare('source',{ requestId:reshadowId,freezeToken:finalDrain.token });
    const recutover=await nextLifecycle.convert('source',{ requestId:reshadowId,freezeToken:finalDrain.token });
    expect(recutover).toMatchObject({ phase:'ready',authority:{ selection:'sqlite',epoch:4,firstWrite:false,stage:'sqlite',storage:{ campaignId:owner.binding.campaignId,adoptionDigest:owner.binding.adoptionDigest } } });
    expect(f.authority.readNarrator('source').snapshot.profile.text).toBe('Retained narrator voice.');
    expect(f.authority.readStory('source').rows.at(-1)).toMatchObject({ text:revision.text,hash:revision.hash });
    const replay=createAcceptanceCoordinator({ directory:path.join(f.root,'campaigns'),authorityRouter:f.authority });
    expect((await replay.preflight('source',candidate,'stale-before-recutover')).outcome).toEqual(accepted.outcome);
    expect((await replay.commit('source',{ command:prepared.command,bundle:{ groups:['stakes','prologue','pressure','location','agency','repression','bookkeeping','travel','compute'] } })).outcome).toEqual(accepted.outcome);
    const currentSql=f.authority.hydrate('source').state;
    await user(()=>f.authority.saveState('source',{ requestId:randomUUID(),state:{ ...currentSql,context:{ ...currentSql.context,worldDay:8 } } },f.authority.stateToken('source')));
    const secondDrain=f.freeze.prepare('source'); f.freeze.acknowledge('source',{ session:'renderer',token:secondDrain.token,drained:true }); await f.freeze.seal('source',{ token:secondDrain.token,verifyResolved:()=>f.authority.assertQuiescent('source') });
    const secondReverse=createGenerationRollback({ dataRoot:f.root,lifetimeLease:f.lease,authority:f.authority,freeze:f.freeze });
    await secondReverse.rollback('source',{ requestId:randomUUID(),freezeToken:secondDrain.token });
    expect(f.authority.resolve('source')).toMatchObject({ stage:'legacy',legacyAdapter:true,epoch:5,firstWrite:false });
    expect(f.authority.hydrate('source').state.context.worldDay).toBe(8); expect(f.authority.readScenes('source',['001'])[0].content).toContain(revision.text);
    expect((await createAcceptanceCoordinator({ directory:path.join(f.root,'campaigns'),authorityRouter:f.authority }).preflight('source',candidate,'old-epoch-three-token')).outcome).toEqual(accepted.outcome);
    const thirdDrain=f.freeze.prepare('source'); f.freeze.acknowledge('source',{ session:'renderer',token:thirdDrain.token,drained:true });
    const thirdId=randomUUID(),third=f.lifecycle(); await third.reshadow('source',{ requestId:thirdId,freezeToken:thirdDrain.token });
    const thirdFinal=f.freeze.prepare('source'); f.freeze.acknowledge('source',{ session:'renderer',token:thirdFinal.token,drained:true });
    await third.prepare('source',{ requestId:thirdId,freezeToken:thirdFinal.token }); await third.convert('source',{ requestId:thirdId,freezeToken:thirdFinal.token });
    expect(f.authority.resolve('source')).toMatchObject({ stage:'sqlite',epoch:6,firstWrite:false });
    const nativeState=f.authority.hydrate('source').state;
    await user(()=>f.authority.saveState('source',{ requestId:randomUUID(),state:{ ...nativeState,messages:[...nativeState.messages,{ id:'native-user',role:'user',content:'Go on.',timestamp:3 },{ id:'native-assistant',role:'assistant',content:'',timestamp:4 }] } },f.authority.stateToken('source')));
    await user(()=>f.authority.transitionDraft('source',{ action:'begin',transitionId:randomUUID(),kind:'initial',profileId:'constrained-local-v1',sourceMessageId:'native-user',assistantMessageId:'native-assistant',archivedUserText:'Go on.' },f.authority.resolve('source').storage));
    expect(f.authority.resolve('source')).toMatchObject({ stage:'retired',epoch:6,firstWrite:true });
    expect(createRecoveryStatus({ dataRoot:f.root,freeze:f.freeze }).inspect('source')).toMatchObject({ state:'retired',gameplay:'sqlite',control:{ epoch:6,firstWrite:true },blockers:[] });
    const finalFreeze=f.freeze.prepare('source'); f.freeze.acknowledge('source',{ session:'renderer',token:finalFreeze.token,drained:true }); await f.freeze.seal('source',{ token:finalFreeze.token,verifyResolved:()=>f.authority.assertQuiescent('source') });
    await expect(createGenerationRollback({ dataRoot:f.root,lifetimeLease:f.lease,authority:f.authority,freeze:f.freeze }).rollback('source',{ requestId:randomUUID(),freezeToken:finalFreeze.token })).rejects.toThrow('rollback-prohibited');
    for(const [file,bytes] of f.sources) expect(fs.readFileSync(file)).toEqual(bytes); expect(fs.existsSync(path.join(f.root,'campaigns/source.acceptance.json'))).toBe(false);
// Ten native artifact drills now also open the production router and reconcile
// read-only state inside the restricted process.
},90000);

it('retains exact historical Phase 3 replay across mounted SQL cutover and rollback at the higher legacy epoch',async()=>{
    const f=fixture(()=>{},true),directory=path.join(f.root,'campaigns'),legacy=await readyLifecycle(directory,'source','Historical Story.'),groups=['stakes','prologue','pressure','location','agency','repression','bookkeeping','travel','compute'];
    const old=createAcceptanceCoordinator({ directory,authorityDirectory:path.join(f.root,'authority') }),ticket=await old.preflight('source',legacy.candidate,legacy.view.saveToken.storageToken),accepted=await old.commit('source',{ ticketId:ticket.ticketId,command:ticket.command,bundle:{ groups } });
    await old.acknowledge('source',accepted.logicalKey,accepted.outcome.head);
    maintainLegacyArchive(directory,'source',[{ target:'archive',after:Buffer.from(legacy.read('.archive.md').toString().replace('Historical Story.','Maintained historical Story.')) }]);
    const originalJournal=JSON.parse(legacy.read('.acceptance.json'));
    expect(originalJournal.maintenance).toHaveLength(1);
    for(const name of fs.readdirSync(directory)) { const file=path.join(directory,name); if(fs.statSync(file).isFile()) f.sources.set(file,fs.readFileSync(file)); }
    const lifecycle=f.lifecycle(),requestId=randomUUID(),preview=await lifecycle.preview('source',{ requestId }); await lifecycle.publish('source',{ requestId,previewDigest:preview.report.digest });
    const conversion=f.freeze.prepare('source'); await lifecycle.prepare('source',{ requestId,freezeToken:conversion.token }); await lifecycle.convert('source',{ requestId,freezeToken:conversion.token });
    const native=createAcceptanceCoordinator({ directory,authorityRouter:f.authority }); expect((await native.preflight('source',legacy.candidate,'stale')).outcome).toEqual(accepted.outcome);
    const frozen=f.freeze.prepare('source'); await f.freeze.seal('source',{ token:frozen.token,verifyResolved:()=>f.authority.assertQuiescent('source') });
    let stopped=false;
    const rollbackId=randomUUID(),operation=createGenerationRollback({ dataRoot:f.root,lifetimeLease:f.lease,authority:f.authority,freeze:f.freeze,boundary:point=>{ if(!stopped && point==='rollback-legacy-backup') { stopped=true; throw new Error('proof-pending'); } } });
    await expect(operation.rollback('source',{ requestId:rollbackId,freezeToken:frozen.token })).rejects.toThrow('proof-pending');
    expect(f.authority.resolve('source').gate).toBe('recovery');
    const closed=createAcceptanceCoordinator({ directory,authorityRouter:f.authority });
    expect((await closed.preflight('source',legacy.candidate,'obsolete')).outcome).toEqual(accepted.outcome);
    expect((await closed.recover('source',accepted.logicalKey)).outcome).toEqual(accepted.outcome);
    expect((await closed.commit('source',{ command:ticket.command,bundle:{ groups } })).outcome).toEqual(accepted.outcome);
    expect(await closed.acknowledge('source',accepted.logicalKey,accepted.outcome.head)).toEqual(accepted.outcome);
    await expect(closed.commit('source',{ command:ticket.command,bundle:{ groups:[] } })).rejects.toThrow('idempotency-key-reused');
    await expect(closed.preflight('source',{ ...legacy.candidate,revisionId:'unseen' })).rejects.toThrow('core-readiness-closed');
    await expect(closed.publication('source',accepted.logicalKey)).rejects.toThrow('publication-not-current');
    expect(()=>f.authority.hydrate('source')).toThrow('core-readiness-closed');
    expect((await operation.rollback('source',{ requestId:rollbackId,freezeToken:frozen.token })).stage).toBe('ready');
    expect(f.authority.resolve('source')).toMatchObject({ legacyAdapter:true,epoch:3,firstWrite:false });
    f.reopen(); const replay=createAcceptanceCoordinator({ directory,authorityRouter:f.authority });
    expect((await replay.preflight('source',legacy.candidate,'stale-original-storage')).outcome).toEqual(accepted.outcome);
    expect((await replay.recover('source',accepted.logicalKey)).outcome).toEqual(accepted.outcome);
    expect(f.authority.readScenes('source',['001'])[0].content).toContain('Maintained historical Story.');
    const owner=f.authority.legacySourceOwner('source'),sourceFiles=adoptedLegacySourceFiles({ dataRoot:f.root,sourceOwner:owner });
    const retained=JSON.parse(sourceFiles.read('campaigns/source.acceptance.json'));
    expect(retained.maintenance).toEqual(originalJournal.maintenance);
    expect(retained.commands).toEqual(originalJournal.commands);
    const reshaded=f.reopen(),reshadowId=randomUUID(),drain=f.freeze.prepare('source');
    const refreshed=await reshaded.reshadow('source',{ requestId:reshadowId,freezeToken:drain.token });
    expect(refreshed.report).toMatchObject({ status:'verified',blockers:[],identity:'retained-canonical-map' });
    expect((await createAcceptanceCoordinator({ directory,authorityRouter:f.authority }).recover('source',accepted.logicalKey)).outcome).toEqual(accepted.outcome);
    for(const [file,bytes] of f.sources) expect(fs.readFileSync(file)).toEqual(bytes);
},30000);
for(const point of ['retained-shadow-intent','retained-shadow-captured','retained-shadow-sql-returned','retained-shadow-compared','retained-shadow-freeze-released']) it(`resumes retained legacy re-shadow after ${point} with renewed renderer drains`,async()=>{
    let armed=false;
    const f=fixture(stage=>{ if(armed && stage===point) { armed=false; throw new Error('reshadow-interrupted'); } },true),first=f.lifecycle(),initialId=randomUUID();
    const preview=await first.preview('source',{ requestId:initialId }); await first.publish('source',{ requestId:initialId,previewDigest:preview.report.digest });
    const conversion=f.freeze.prepare('source'); await first.prepare('source',{ requestId:initialId,freezeToken:conversion.token }); await first.convert('source',{ requestId:initialId,freezeToken:conversion.token });
    const reverse=f.freeze.prepare('source'); await f.freeze.seal('source',{ token:reverse.token,verifyResolved:()=>f.authority.assertQuiescent('source') });
    await createGenerationRollback({ dataRoot:f.root,lifetimeLease:f.lease,authority:f.authority,freeze:f.freeze }).rollback('source',{ requestId:randomUUID(),freezeToken:reverse.token });
    const binding=f.authority.resolve('source').storage;
    for(const session of ['first','second']) f.freeze.register('source',session);
    const frozen=f.freeze.prepare('source'),requestId=randomUUID();
    for(const session of ['first','second']) f.freeze.acknowledge('source',{ session,token:frozen.token,drained:true });
    armed=true; await expect(f.lifecycle().reshadow('source',{ requestId,freezeToken:frozen.token })).rejects.toThrow('reshadow-interrupted');
    let resumed=f.reopen({ reboot:true }),token=frozen.token;
    if(point!=='retained-shadow-freeze-released') {
        await expect(resumed.resume('source',{ requestId,freezeToken:token })).rejects.toThrow();
        token=f.freeze.resume('source',{ token,expectedEpoch:frozen.epoch }).token;
        for(const session of ['first','second']) f.freeze.register('source',session);
        f.freeze.acknowledge('source',{ session:'first',token,drained:true });
        await expect(resumed.resume('source',{ requestId,freezeToken:token })).rejects.toThrow('renderer-drain-required');
        if(point==='retained-shadow-captured') {
            const epoch=f.freeze.inspect('source').epoch;
            resumed=f.reopen({ reboot:true }); token=f.freeze.resume('source',{ token,expectedEpoch:epoch }).token;
            for(const session of ['first','second']) f.freeze.register('source',session);
            f.freeze.acknowledge('source',{ session:'first',token,drained:true });
            await expect(resumed.resume('source',{ requestId,freezeToken:token })).rejects.toThrow('renderer-drain-required');
        }
        f.freeze.acknowledge('source',{ session:'second',token,drained:true });
    }
    const result=await resumed.resume('source',{ requestId,freezeToken:token });
    expect(result).toMatchObject({ phase:'published',report:{ status:'verified',identity:'retained-canonical-map' },authority:{ stage:'shadow',selection:'legacy',legacyAdapter:true,firstWrite:false,epoch:3,storage:binding } });
    expect(()=>f.authority.readStory('source')).toThrow('candidate-authority-unavailable');
    expect(f.authority.hydrate('source').state.context.worldDay).toBe(1);
    expect((await resumed.reshadow('source',{ requestId,freezeToken:token })).report).toEqual(result.report);
    for(const [file,bytes] of f.sources) expect(fs.readFileSync(file)).toEqual(bytes);
},30000);

it('permanently rejects mounted true rollback after the first durable SQL core write',async()=>{
    const f=fixture(()=>{},true),lifecycle=f.lifecycle(),requestId=randomUUID(),preview=await lifecycle.preview('source',{ requestId }); await lifecycle.publish('source',{ requestId,previewDigest:preview.report.digest });
    const conversion=f.freeze.prepare('source'); await lifecycle.prepare('source',{ requestId,freezeToken:conversion.token }); await lifecycle.convert('source',{ requestId,freezeToken:conversion.token });
    f.freeze.register('source','renderer');
    await f.freeze.withRequest({ campaign:'source',session:'renderer',epoch:f.freeze.read('source').epoch,category:'save' },()=>f.authority.saveCollection('source',{ requestId:randomUUID(),family:'npcs',value:[{ id:'first-live',name:'New actor' }] },f.authority.stateToken('source')));
    const binding=f.authority.resolve('source').storage,frozen=f.freeze.prepare('source'); f.freeze.acknowledge('source',{ session:'renderer',token:frozen.token,drained:true }); await f.freeze.seal('source',{ token:frozen.token,verifyResolved:()=>f.authority.assertQuiescent('source') });
    const operation=createGenerationRollback({ dataRoot:f.root,lifetimeLease:f.lease,authority:f.authority,freeze:f.freeze });
    for(let attempt=0;attempt<2;attempt++) await expect(operation.rollback('source',{ requestId:randomUUID(),freezeToken:frozen.token })).rejects.toThrow('rollback-prohibited');
    expect(f.authority.resolve('source')).toMatchObject({ stage:'retired',firstWrite:true,storage:binding });
    for(const [file,bytes] of f.sources) expect(fs.readFileSync(file)).toEqual(bytes);
},30000);

it('reports exact source locators and hashes for unreviewed control fields without guessing authority',async()=>{
    const f=fixture(),file=path.join(f.root,'campaigns/source.npcs.json');
    fs.writeFileSync(file,JSON.stringify([{ id:'controlled',name:'Private actor name',controller:'human' }])); const bytes=fs.readFileSync(file),requestId=randomUUID(),lifecycle=f.lifecycle();
    await expect(lifecycle.preview('source',{ requestId })).rejects.toThrow('unreviewed-actor-control-encoding');
    const report=lifecycle.status('source',{ requestId }).report;
    expect(report.blockers[0].findings).toEqual([{ code:'unreviewed-actor-control-encoding',family:'npcs',source:'campaigns/source.npcs.json',sourceHash:hash(bytes),locator:'$/0',fields:['controller'] }]);
    expect(JSON.stringify(report)).not.toContain('Private actor name'); expect(fs.readFileSync(file)).toEqual(bytes); expect(f.authority.resolve('source').adopted).toBe(false);
});

it('returns consumed core saves through the mounted freeze fence while rejecting unseen writes at the sink',async()=>{
    const f=fixture(()=>{},true),lifecycle=f.lifecycle(),requestId=randomUUID(),preview=await lifecycle.preview('source',{ requestId }); await lifecycle.publish('source',{ requestId,previewDigest:preview.report.digest });
    const conversion=f.freeze.prepare('source'); await lifecycle.prepare('source',{ requestId,freezeToken:conversion.token }); await lifecycle.convert('source',{ requestId,freezeToken:conversion.token });
    f.freeze.register('source','renderer');
    const app=express(); app.use(express.json()); app.use('/api/campaigns/:id',campaignFreezeRequestScope(f.freeze)); app.use(createCanonicalAuthorityRoutes(f.authority));
    const token=f.authority.stateToken('source'),body={ requestId:randomUUID(),state:{ ...f.authority.hydrate('source').state,context:{ worldDay:2 } } };
    const saved=await request(app).post('/api/campaigns/source/core/state-save').set('X-Campaign-Session','renderer').set('X-Campaign-Writer-Epoch',String(f.freeze.read('source').epoch)).set('X-Phase3-State-Token',encodeURIComponent(JSON.stringify(token))).send(body);
    expect(saved.status,JSON.stringify(saved.body)).toBe(200);
    const current=f.authority.stateToken('source'),frozen=f.freeze.prepare('source'); f.freeze.acknowledge('source',{ session:'renderer',token:frozen.token,drained:true }); await f.freeze.seal('source',{ token:frozen.token,verifyResolved:()=>f.authority.assertQuiescent('source') });
    const duplicate=await request(app).post('/api/campaigns/source/core/state-save').send(body); expect(duplicate.status,JSON.stringify(duplicate.body)).toBe(200); expect(duplicate.body).toMatchObject({ status:'duplicate',value:saved.body.value });
    const unseen=await request(app).post('/api/campaigns/source/core/state-save').set('X-Phase3-State-Token',encodeURIComponent(JSON.stringify(current))).send({ ...body,requestId:randomUUID() }); expect(unseen.body.code).toBe('campaign-frozen');
    expect(f.authority.hydrate('source').state.context.worldDay).toBe(2); expect(f.authority.resolve('source').firstWrite).toBe(false);
},30000);
it('keeps adopted-legacy gameplay closed between rollback publication and readiness while allowing exact consumed save lookup',async()=>{
    let stop=true;
    const f=fixture(()=>{},true),lifecycle=f.lifecycle(),requestId=randomUUID(),preview=await lifecycle.preview('source',{ requestId }); await lifecycle.publish('source',{ requestId,previewDigest:preview.report.digest });
    const conversion=f.freeze.prepare('source'); await lifecycle.prepare('source',{ requestId,freezeToken:conversion.token }); await lifecycle.convert('source',{ requestId,freezeToken:conversion.token });
    f.freeze.register('source','renderer'); const old=f.authority.stateToken('source'),body={ requestId:randomUUID(),state:{ ...f.authority.hydrate('source').state,context:{ worldDay:3 } } };
    await f.freeze.withRequest({ campaign:'source',session:'renderer',epoch:f.freeze.read('source').epoch,category:'save' },()=>f.authority.saveState('source',body,old));
    const frozen=f.freeze.prepare('source'); f.freeze.acknowledge('source',{ session:'renderer',token:frozen.token,drained:true }); await f.freeze.seal('source',{ token:frozen.token,verifyResolved:()=>f.authority.assertQuiescent('source') });
    const reverse=createGenerationRollback({ dataRoot:f.root,lifetimeLease:f.lease,authority:f.authority,freeze:f.freeze,boundary:point=>{ if(stop && point==='rollback-legacy-backup') { stop=false; throw new Error('before-proof'); } } }),rollbackId=randomUUID();
    await expect(reverse.rollback('source',{ requestId:rollbackId,freezeToken:frozen.token })).rejects.toThrow('before-proof');
    expect(f.authority.resolve('source')).toMatchObject({ legacyAdapter:true,gate:'recovery' }); expect(()=>f.authority.hydrate('source')).toThrow('core-readiness-closed'); expect(()=>f.authority.readScenes('source',['001'])).toThrow('core-readiness-closed');
    expect((await f.authority.saveState('source',body,null)).status).toBe('duplicate');
    await reverse.rollback('source',{ requestId:rollbackId,freezeToken:frozen.token }); expect(f.authority.hydrate('source').state.context.worldDay).toBe(3);
},30000);

for(const point of ['shadow-abort-intent','shadow-abort-sql-returned','shadow-abort-freeze-released']) it(`resumes explicit shadow abort at ${point} without losing identity or publishing candidate gameplay`,async()=>{
    let stop=true;
    const f=fixture(stage=>{ if(stop && stage===point) { stop=false; throw new Error('abort-stopped'); } }),lifecycle=f.lifecycle(),requestId=randomUUID();
    const preview=await lifecycle.preview('source',{ requestId }); await lifecycle.publish('source',{ requestId,previewDigest:preview.report.digest });
    const binding=f.authority.resolve('source').storage;
    f.freeze.register('source','first'); f.freeze.register('source','second'); const frozen=f.freeze.prepare('source');
    f.freeze.acknowledge('source',{ session:'first',token:frozen.token,drained:true });
    await expect(lifecycle.abort('source',{ requestId,freezeToken:frozen.token })).rejects.toThrow('renderer-drain-required');
    f.freeze.acknowledge('source',{ session:'second',token:frozen.token,drained:true });
    await expect(lifecycle.abort('source',{ requestId,freezeToken:frozen.token })).rejects.toThrow('abort-stopped');
    const restarted=f.reopen({ reboot:true }); let token=frozen.token;
    if(point!=='shadow-abort-freeze-released') {
        await expect(restarted.resume('source',{ requestId,freezeToken:token })).rejects.toThrow('campaign-freeze-fence-conflict');
        const resumed=f.freeze.resume('source',{ token,expectedEpoch:frozen.epoch }); token=resumed.token;
        f.freeze.register('source','first'); f.freeze.register('source','second');
        f.freeze.acknowledge('source',{ session:'first',token,drained:true });
        await expect(restarted.resume('source',{ requestId,freezeToken:token })).rejects.toThrow('renderer-drain-required');
        f.freeze.acknowledge('source',{ session:'second',token,drained:true });
    }
    const app=express(); app.use(express.json()); app.use(createShadowLifecycleRoutes(restarted));
    const response=await request(app).post('/api/campaigns/source/authority/operation/resume').send({ requestId,freezeToken:token });
    expect(response.status,JSON.stringify(response.body)).toBe(200);
    expect(response.body).toMatchObject({ phase:'aborted',authority:{ stage:'legacy',selection:'legacy',adopted:true,legacyAdapter:false,gate:'candidate',firstWrite:false,epoch:1,storage:binding } });
    expect((await request(app).post('/api/campaigns/source/authority/shadow/abort').send({ requestId,freezeToken:token })).body.phase).toBe('aborted');
    expect(()=>f.authority.assertLegacyCoreAccess('source')).not.toThrow();
    expect(()=>f.authority.readStory('source')).toThrow('candidate-authority-unavailable');
    await expect(restarted.convert('source',{ requestId,freezeToken:token })).rejects.toThrow();
    const db=openLiveCampaignDb({ file:createStorageCatalog(f.root).inspect('source').dbFile,mode:'inspect-readonly' });
    try { expect(db.prepare("SELECT count(*) n FROM core_transitions WHERE action='abort'").get().n).toBe(1); expect(db.prepare('SELECT sum(first_write) n FROM domain_authority').get().n).toBe(0); } finally { db.close(); }
    for(const [file,bytes] of f.sources) expect(fs.readFileSync(file)).toEqual(bytes);
},30000);

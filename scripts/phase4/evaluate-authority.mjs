import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createHash } from 'node:crypto';
import { openLiveCampaignDb,liveTransaction } from '../../server/db/liveCampaignDb.js';
import { CampaignRepository } from '../../server/repositories/live/CampaignRepository.js';
import { CanonicalRepository } from '../../server/repositories/live/CanonicalRepository.js';
import { AuthorityRepository } from '../../server/repositories/live/AuthorityRepository.js';
import { captureSnapshot } from '../../server/services/campaignMigration/snapshot.js';
import { importCanonicalSnapshot } from '../../server/services/canonicalAdoption/import.js';
import { verifyCanonicalSnapshot } from '../../server/services/canonicalAdoption/verify.js';
import { createMutationService } from '../../server/services/canonicalAuthority/mutationService.js';
import { backupLiveGeneration,isolatedRestoreLiveBackup } from '../../server/services/canonicalAuthority/backup.js';
import { evaluateProductionAuthority } from './production-authority-scenario.mjs';
import { evaluateHostConversion } from './host-conversion-scenario.mjs';
import { evaluateHostRollback } from './host-rollback-scenario.mjs';
import { evaluateEmptyCampaign } from './empty-campaign-scenario.mjs';
import { evaluateDeleteRecreate } from './delete-recreate-scenario.mjs';
import { evaluateSchemaUpgrade } from './schema-upgrade-scenario.mjs';
import { evaluatePortableLifecycle } from './portable-lifecycle-scenario.mjs';
import { deriveAuthorityCompletion,loadClosureEvidence } from './completion-evidence.mjs';
import { ShadowRepository } from '../../server/repositories/live/ShadowRepository.js';
import { readShadowSource } from '../../server/services/canonicalAdoption/shadowSource.js';
import { BackupRepository } from '../../server/repositories/live/BackupRepository.js';
import { createRestoreGeneration } from '../../server/repositories/live/RestoreRepository.js';
import { canonical } from '../../server/repositories/live/value.js';
import { createDraftLifecycleService } from '../../server/services/draftLifecycleService.js';
import { createAcceptanceCoordinator } from '../../server/services/acceptanceCoordinator.js';
import { acceptanceCandidate } from '@narrative/engine/contracts/draftLifecycle';
import { createStorageCatalog } from '../../server/services/canonicalAdoption/storageCatalog.js';
import { createAuthorityRouter } from '../../server/services/canonicalAuthority/router.js';
import { registerCoreAuthority } from '../../server/lib/coreAuthorityBoundary.js';
import { createAcceptanceRouter } from '../../server/routes/acceptance.js';
import { captureLegacyShadowOperations } from '../../server/routes/canonicalShadow.js';
import express from 'express';
import request from 'supertest';
import { evaluateHistoryBlockers } from '../../server/__tests__/phase4/blockerEvidence.mjs';
import { verifyPrivateRoots } from './private-root-evidence.mjs';

const output=path.resolve('.eval-output/phase4'),measurements=[];
fs.mkdirSync(output,{ recursive:true });
const assert=(condition,code)=>{ if (!condition) throw new Error(code); };
const encoded=value=>JSON.stringify(value,null,2)+'\n';
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const stat=file=>fs.existsSync(file)?fs.statSync(file).size:0;
async function evaluateRecordedShadowAcceptance() {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'phase4-authority-eval-'));
    let db,authority,unregister;
    try {
        const dataRoot=path.join(root,'data'),directory=path.join(dataRoot,'campaigns'),authorityDirectory=path.join(dataRoot,'authority');
        fs.mkdirSync(directory,{ recursive:true });
        const write=(suffix,value)=>fs.writeFileSync(path.join(directory,'synthetic'+suffix),JSON.stringify(value));
        write('.json',{ id:'synthetic',name:'Shadow evaluator' });
        write('.state.json',{ context:{ playerCharacter:{ id:'pc',name:'Player',isPC:true },characterProfileData:{ hp:{ current:10,max:10,note:'keep' } } },messages:[] });
        const lifecycle=createDraftLifecycleService({ directory,authorityDirectory });
        const prepareDraft=async(index)=>{
            const state=JSON.parse(fs.readFileSync(path.join(directory,'synthetic.state.json'))),user='user-'+index,assistant='assistant-'+index,text='Exact shadow Story '+index+'.';
            state.messages.push({ id:user,role:'user',content:'Wait.',timestamp:index*2 },{ id:assistant,role:'assistant',content:text,timestamp:index*2+1 }); write('.state.json',state);
            const begun=await lifecycle.transition('synthetic',{ action:'begin',kind:'initial',profileId:'current',sourceMessageId:user,assistantMessageId:assistant,archivedUserText:'Wait.' });
            const finished=await lifecycle.transition('synthetic',{ action:'finish',setId:begun.document.activeSetId,attemptId:begun.attempt.id,status:'completed',text,expectedVersion:begun.version });
            return { candidate:acceptanceCandidate(finished.document.sets.at(-1),text),storageToken:finished.saveToken.storageToken };
        };
        const groups=['stakes','prologue','pressure','location','agency','repression','bookkeeping','travel','compute'],coordinator=createAcceptanceCoordinator({ directory,authorityDirectory });
        const initial=await prepareDraft(1),ticket=await coordinator.preflight('synthetic',initial.candidate,initial.storageToken),accepted=await coordinator.commit('synthetic',{ ticketId:ticket.ticketId,command:ticket.command,bundle:{ groups,contextPatch:{ worldDay:1 } } });
        await coordinator.acknowledge('synthetic',accepted.logicalKey,accepted.outcome.head);
        captureSnapshot({ dataRoot,campaign:'synthetic',artifactRoot:path.join(root,'artifacts'),artifactKey:'source' });
        const snapshot=path.join(root,'artifacts/source/snapshot'),candidateFile=path.join(root,'candidate.sqlite');
        db=openLiveCampaignDb({ file:candidateFile,mode:'create-candidate' });
        const imported=importCanonicalSnapshot({ db,snapshot }),binding=new CampaignRepository(db).binding(); db.close();
        const catalog=createStorageCatalog(dataRoot),generation=path.join(dataRoot,'live-campaigns/shadow-root/generations',binding.generation);
        catalog.replace(0,()=>[{ storageKey:'synthetic',rootKey:'shadow-root',phase:'adopting',...binding }]);
        fs.mkdirSync(path.join(generation,'legacy'),{ recursive:true }); fs.renameSync(candidateFile,path.join(generation,'campaign.sqlite'));
        fs.mkdirSync(path.join(generation,'evidence')); fs.cpSync(snapshot,path.join(generation,'evidence/initial'),{ recursive:true });
        fs.writeFileSync(path.join(generation,'legacy/remainders.json'),JSON.stringify(imported.remainders));
        fs.writeFileSync(path.join(dataRoot,'live-campaigns/shadow-root/campaign.json'),JSON.stringify({ format:'live-campaign-v1',...binding }));
        catalog.replace(catalog.read().version,entries=>entries.map(row=>({ ...row,phase:'ready' })));
        authority=createAuthorityRouter({ dataRoot }); unregister=registerCoreAuthority(directory,authority);
        authority.observeShadow('synthetic'); assert(authority.verifyShadow('synthetic',{ snapshot,remainders:imported.remainders }).ready,'shadow-eval-initial-compare-failed');
        const app=express(),failures=[]; app.use(express.json()); app.use('/api/campaigns/:id',captureLegacyShadowOperations(authority,{ onFailure:code=>failures.push(code) })); app.use(createAcceptanceRouter(coordinator,authority));
        const draft=await prepareDraft(2),prepared=await request(app).post('/api/campaigns/synthetic/acceptance/prepare').send(draft); assert(prepared.status===200,'shadow-eval-public-preflight-failed');
        const started=performance.now(),committed=await request(app).post('/api/campaigns/synthetic/acceptance/commit').send({ ticketId:prepared.body.ticketId,command:prepared.body.command,bundle:{ groups,contextPatch:{ worldDay:2,characterProfileData:{ hp:{ current:8,max:10,note:'keep' } } } } });
        assert(committed.status===200,'shadow-eval-public-commit-failed');
        const acceptanceAndProjectionMs=Math.round((performance.now()-started)*1000)/1000;
        const beforeAcknowledgement=fs.readFileSync(path.join(directory,'synthetic.acceptance.json'));
        assert((await request(app).post('/api/campaigns/synthetic/acceptance/acknowledge').send({ logicalKey:committed.body.logicalKey,head:committed.body.outcome.head })).status===200,'shadow-eval-public-ack-failed');
        assert(!beforeAcknowledgement.equals(fs.readFileSync(path.join(directory,'synthetic.acceptance.json'))),'shadow-eval-ack-not-advanced');
        const files=fs.readdirSync(directory).filter(name=>fs.statSync(path.join(directory,name)).isFile()),sourceHashes=files.map(name=>[name,sha(fs.readFileSync(path.join(directory,name)))]);
        assert(failures.length===0,'shadow-eval-worker-failed');
        assert(authority.resolve('synthetic').selection==='legacy' && !authority.observeShadow('synthetic').ready,'shadow-eval-candidate-opened-readiness');
        const captureStarted=performance.now(); captureSnapshot({ dataRoot,campaign:'synthetic',artifactRoot:path.join(root,'artifacts'),artifactKey:'current' });
        const finalCaptureMs=Math.round((performance.now()-captureStarted)*1000)/1000,currentSnapshot=path.join(root,'artifacts/current/snapshot'),verifyStarted=performance.now();
        assert(authority.verifyShadow('synthetic',{ snapshot:currentSnapshot,baselineSnapshot:snapshot }).ready,'shadow-eval-final-source-compare-failed');
        const finalVerificationMs=Math.round((performance.now()-verifyStarted)*1000)/1000,remainderFile=path.join(generation,'legacy/remainders.json'),originalRemainder=fs.readFileSync(remainderFile),altered=JSON.parse(originalRemainder);
        altered.state.context.worldDay=999; fs.writeFileSync(remainderFile,JSON.stringify(altered)); assert(!authority.observeShadow('synthetic').ready,'shadow-eval-remainder-drift-not-detected');
        fs.writeFileSync(remainderFile,originalRemainder); assert(!authority.observeShadow('synthetic').ready,'shadow-eval-remainder-return-reused-proof');
        assert(authority.verifyShadow('synthetic',{ snapshot:currentSnapshot,baselineSnapshot:snapshot }).ready,'shadow-eval-remainder-recompare-failed');
        let rejected=false; try { authority.readStory('synthetic'); } catch(error) { rejected=error.code==='candidate-authority-unavailable'; } assert(rejected,'shadow-eval-candidate-selected-for-gameplay');
        authority.close(); db=openLiveCampaignDb({ file:path.join(generation,'campaign.sqlite'),mode:'inspect-readonly',binding });
        assert(db.prepare('SELECT count(*) n FROM turns').get().n===2 && db.prepare('SELECT sum(first_write) n FROM domain_authority').get().n===0,'shadow-eval-history-or-latch-conflict');
        assert(db.prepare("SELECT current FROM health_resources WHERE resource='hp'").get().current===8,'shadow-eval-critical-health-not-projected');
        assert(db.prepare("SELECT count(*) n FROM legacy_effect_batches WHERE status<>'completed'").get().n===0,'shadow-eval-residual-not-reconciled');
        const outcome=db.prepare('SELECT result FROM command_outcomes WHERE logical_key=?').get(committed.body.logicalKey); assert(outcome && outcome.result===canonical(committed.body.outcome),'shadow-eval-original-outcome-not-retained');
        const remainder=JSON.parse(fs.readFileSync(path.join(generation,'legacy/remainders.json'))); assert(remainder.state.context.characterProfileData.hp.note==='keep' && !Object.hasOwn(remainder.state.context.characterProfileData.hp,'current'),'shadow-eval-core-remainder-overlap');
        const hashes=db.prepare('SELECT hash FROM turn_revisions ORDER BY created_commit').all().map(row=>row.hash);
        for(const [name,hash] of sourceHashes) assert(sha(fs.readFileSync(path.join(directory,name)))===hash,'shadow-eval-source-bytes-mutated');
        measurements.push({ fixture:'mounted-recorded-shadow-acceptance',timingsMs:{ acceptanceAndProjectionMs,finalCaptureMs,finalVerificationMs },walBytes:stat(path.join(generation,'campaign.sqlite-wal')),databaseBytes:stat(path.join(generation,'campaign.sqlite')),notes:'Shared P3 HTTP commit plus mounted candidate projection, required residual reconciliation and independent sealed-source comparison; no provider or production freeze/cutover.' });
        return { fixture:'mounted-recorded-shadow-acceptance',scope:'public-phase3-acceptance-and-candidate-projection',acceptedTurns:2,visibleHashes:hashes,sharedHealthCurrent:8,exactOutcome:'retained',residualReconciliation:'completed',sourceBytes:'preserved',firstWriteLatch:'false-all-core',candidateGameplay:'rejected',finalSourceReadiness:'verified-against-original-baseline',remainderDrift:'blocked-and-fresh-comparison-required' };
    } finally {
        unregister?.(); authority?.close(); if(db?.open) db.close();
        if(path.dirname(root)!==os.tmpdir() || !path.basename(root).startsWith('phase4-authority-eval-')) throw new Error('unsafe-shadow-evaluator-cleanup');
        fs.rmSync(root,{ recursive:true,force:true });
    }
}
async function run() {
    const results=[],productionFixtures=[];
    for (const [name,count] of [['empty',0],['ten',10],['history',250],['large-history',3000]]) {
        const root=fs.mkdtempSync(path.join(os.tmpdir(),'phase4-authority-eval-'));
        let db;
        try {
            const dataRoot=path.join(root,'data'),campaignDir=path.join(dataRoot,'campaigns'),artifactRoot=path.join(root,'artifacts'),file=path.join(root,'live.sqlite');
            fs.mkdirSync(campaignDir,{ recursive:true });
            const write=(suffix,value)=>fs.writeFileSync(path.join(campaignDir,'synthetic'+suffix),typeof value==='string'?value:JSON.stringify(value));
            write('.json',{ id:'synthetic',name:'Synthetic' });
            write('.state.json',{ context:{ inventoryItems:[{ id:'coin',name:'Coin',qty:1 }],...(count===10?{ playerCharacter:{ id:'pc',name:'Evaluator PC' },characterProfileData:{ hp:{ current:10,max:10,displayNote:'Retain annotation',presentation:{ color:'red' } } } }:{}) },messages:[] });
            write('.archive.index.json',Array.from({ length:count },(_,index)=>({ sceneId:String(index+1).padStart(3,'0') })));
            write('.archive.md',Array.from({ length:count },(_,index)=>`## SCENE ${String(index+1).padStart(3,'0')}\n*synthetic*\n\n**[USER]**\nAction ${index}.\n\n**[GM]**\n  Snow é›ª ${index}. \n\n---\n\n`).join(''));
            const timings={};
            async function measure(label,action) { const start=performance.now(),result=await action(); timings[label]=Math.round((performance.now()-start)*1000)/1000; return result; }
            const captured=await measure('sourceCaptureMs',()=>captureSnapshot({ dataRoot,artifactRoot,campaign:'synthetic',artifactKey:'source' }));
            const snapshot=path.join(artifactRoot,'source/snapshot');
            db=await measure('createSchemaMs',()=>openLiveCampaignDb({ file,mode:'create-candidate' }));
            const imported=await measure('typedImportMs',()=>importCanonicalSnapshot({ db,snapshot }));
            const verification=await measure('independentVerificationMs',()=>verifyCanonicalSnapshot({ db,snapshot,remainders:imported.remainders }));
            assert(verification.status==='verified','typed-import-verification-failed');
            db.prepare('UPDATE items SET quantity=2').run();
            assert(verifyCanonicalSnapshot({ db,snapshot }).status==='blocked','shadow-divergence-not-detected');
            db.prepare('UPDATE items SET quantity=1').run();
            if(count===10) {
                const options={ dataRoot,campaign:'synthetic' },shadow=new ShadowRepository(db,imported.campaign),source=readShadowSource(options);
                shadow.observe(source,'initial-import'); assert(shadow.verify({ snapshot,remainders:imported.remainders,source }).ready,'shadow-initial-proof-failed');
                const stateFile=path.join(campaignDir,'synthetic.state.json'),sourceBytes=fs.readFileSync(stateFile),changed=JSON.parse(sourceBytes); changed.context.phase4Probe=true; fs.writeFileSync(stateFile,JSON.stringify(changed));
                const moved=readShadowSource(options); assert(!shadow.observe(moved,'independent-source-check').ready,'shadow-notification-gap-not-blocked');
                fs.writeFileSync(stateFile,sourceBytes);
                assert(!shadow.observe(source,'source-restored').ready,'shadow-source-return-reused-stale-proof');
                assert(shadow.verify({ snapshot,remainders:imported.remainders,source }).ready,'shadow-source-return-compare-failed');
                const shadowBinding=new CampaignRepository(db).binding(); db.close(); db=openLiveCampaignDb({ file,mode:'open-live',binding:shadowBinding });
                assert(new ShadowRepository(db,imported.campaign).status(source).ready,'shadow-restart-lost-proof');
                productionFixtures.push({ fixture:'shadow-currentness',scope:'repository-candidate-with-real-source-fingerprints',notificationGap:'blocked',sourceReturn:'fresh-comparison-required',restart:'proof-retained',candidateAuthority:'unchanged-legacy-owner' });
            }
            const allocator=new CampaignRepository(db),binding=allocator.binding(),authority=new AuthorityRepository(db,binding.campaignId);
            let blocked=false;
            try { liveTransaction(db,()=>authority.transition('prepare-cutover')); } catch (error) { blocked=error.code==='verification-required'; }
            assert(blocked,'unverified-cutover-not-blocked');
            liveTransaction(db,()=>{ authority.transition('verify',{ sourceDigest:captured.manifest.digest,proofDigest:verification.semanticDigest }); authority.transition('prepare-cutover'); });
            const members=[{ path:'campaign.json',bytes:Buffer.from(encoded({ format:'live-campaign-v1',campaignId:binding.campaignId,adoptionDigest:binding.adoptionDigest,generation:binding.generation,incarnation:binding.incarnation })) },{ path:'assets-manifest.json',bytes:Buffer.from(encoded(captured.manifest.objects)) },{ path:'evidence/manifest.json',bytes:fs.readFileSync(path.join(snapshot,'manifest.json')) },...captured.manifest.sources.filter(source=>source.presence==='present').map(source=>({ path:'evidence/source/'+source.path,bytes:fs.readFileSync(path.join(snapshot,'source',source.path)) })),...Object.entries(imported.remainders).map(([family,value])=>({ path:'legacy/'+family+'.json',bytes:Buffer.from(encoded(value)) }))];
            async function drill(label) {
                const backup=path.join(root,label),before=db;
                const artifact=await measure(label+'BackupMs',()=>backupLiveGeneration({ db:before,destination:backup,members,fence:{ closed:true,campaign:binding.campaignId,generation:binding.generation } }));
                before.close(); db=null;
                fs.renameSync(file,file+'.unavailable'); fs.renameSync(dataRoot,dataRoot+'.unavailable'); fs.renameSync(snapshot,snapshot+'.unavailable');
                const proof=await measure(label+'RestoreMs',()=>isolatedRestoreLiveBackup({ backup,restoreRoot:path.join(root,label+'-isolated'),unavailableRoots:[file,dataRoot,snapshot],forbiddenRoots:[dataRoot,process.cwd()] }));
                assert(proof.artifactDigest===artifact.artifactDigest,'artifact-proof-mismatch');
                fs.renameSync(file+'.unavailable',file); fs.renameSync(dataRoot+'.unavailable',dataRoot); fs.renameSync(snapshot+'.unavailable',snapshot);
                db=await measure(label+'ReopenMs',()=>openLiveCampaignDb({ file,mode:'open-live',binding }));
                return proof;
            }
            const preproof=await drill('precutover');
            liveTransaction(db,()=>new AuthorityRepository(db,binding.campaignId).transition('commit-cutover',{ sourceDigest:captured.manifest.digest,proofDigest:preproof.digest,nextEpoch:2 }));
            let cutoverProof=await drill('cutover'),ownerEpoch=2,rollbackBeforeWrite='not-exercised-in-this-fixture';
            if(count===0) {
                liveTransaction(db,()=>new AuthorityRepository(db,binding.campaignId).transition('rollback',{ nextEpoch:3 }));
                db.close(); db=await measure('rollbackReopenMs',()=>openLiveCampaignDb({ file,mode:'open-live',binding }));
                assert(new AuthorityRepository(db,binding.campaignId).rows().every(row=>row.stage==='legacy' && row.epoch===3 && row.first_write===0),'prewrite-whole-core-rollback-failed');
                liveTransaction(db,()=>new AuthorityRepository(db,binding.campaignId).transition('begin-shadow'));
                db.close(); db=await measure('reshadowReopenMs',()=>openLiveCampaignDb({ file,mode:'open-live',binding }));
                const refreshed=verifyCanonicalSnapshot({ db,snapshot,remainders:imported.remainders }); assert(refreshed.status==='verified','reshadow-typed-compare-failed');
                liveTransaction(db,()=>{ const control=new AuthorityRepository(db,binding.campaignId); control.transition('verify',{ sourceDigest:captured.manifest.digest,proofDigest:refreshed.semanticDigest }); control.transition('prepare-cutover'); });
                await drill('pre-recutover');
                liveTransaction(db,()=>new AuthorityRepository(db,binding.campaignId).transition('commit-cutover',{ nextEpoch:4 }));
                cutoverProof=await drill('recutover'); ownerEpoch=4; rollbackBeforeWrite='permitted-higher-epoch-restart-reshadow-recutover';
            }
            if(count!==10) liveTransaction(db,()=>new AuthorityRepository(db,binding.campaignId).openReadiness(cutoverProof));
            if(count===10) {
                db.close(); db=null;
                const runtime=await evaluateProductionAuthority({ dataRoot,file,binding,remainders:imported.remainders,snapshot,preProof:preproof,cutoverProof,assert });
                productionFixtures.push(runtime.projection);
                measurements.push({ fixture:runtime.projection.fixture,timingsMs:runtime.timingsMs,notes:'Mounted draft/acceptance routes with real SQL and residual reconciliation; repository-prepared disposable cutover, no model/vector work. No universal thresholds.' });
                db=openLiveCampaignDb({ file,mode:'open-live',binding });
            }
            const oldFiction=path.join(root,'before-first-write.sqlite');
            if(count===250) await measure('restoreSourceNativeBackupMs',()=>new BackupRepository(db).backup(oldFiction));
            const service=createMutationService({ db,authorize:()=>true });
            const command=liveTransaction(db,()=>({ campaignId:binding.campaignId,commandId:new CampaignRepository(db).allocate('command',binding.campaignId),domainId:'identity-control',kind:'entity.create',provenance:{ origin:'current-user-action' },expectedOwner:'sqlite.identity',expectedFormatEpoch:ownerEpoch,expectedVersion:{ mode:'create-if-absent' },idempotency:{ mode:'caller-key',key:'one-action' },payload:{ kind:'entity.create',entityKind:'npc',name:'Synthetic',controller:'engine',primaryPc:false } }));
            const applied=await measure('sqlTransactionMs',()=>service.apply(command,binding)),retry=service.apply({ ...command,expectedOwner:'legacy-runtime',expectedFormatEpoch:99 },{ nonce:'stale' });
            assert(retry.status==='duplicate' && retry.version===applied.version,'historical-replay-failed');
            const core=new AuthorityRepository(db,binding.campaignId).rows(); assert(core.every(row=>row.first_write===1),'whole-core-latch-missing');
            let rollbackRejected=false;
            try { liveTransaction(db,()=>new AuthorityRepository(db,binding.campaignId).transition('rollback',{ nextEpoch:ownerEpoch+1 })); } catch (error) { rollbackRejected=error.code==='rollback-prohibited'; }
            assert(rollbackRejected,'postwrite-rollback-not-rejected');
            if(count===250) {
                const destination=path.join(root,'restored-generation.sqlite'),state=await measure('restoreGenerationMergeMs',()=>createRestoreGeneration({ sourceFile:oldFiction,displaced:db,generation:'restored-evaluator-generation',destination,parentBackupDigest:sha(fs.readFileSync(oldFiction)) }));
                const restored=openLiveCampaignDb({ file:destination,mode:'open-live',binding:{ ...binding,generation:state.storage.generation,nonce:state.storage.nonce } });
                try {
                    assert(restored.prepare("SELECT count(*) n FROM entities WHERE name='Synthetic'").get().n===0,'restore-copied-displaced-fiction');
                    const runtime=createMutationService({ db:restored,authorize:()=>true }),historical=runtime.apply(command,binding);
                    assert(historical.status==='duplicate' && historical.disposition==='displaced','restore-consumed-outcome-lost');
                    const fresh=liveTransaction(restored,()=>({ ...command,commandId:new CampaignRepository(restored).allocate('command',binding.campaignId),idempotency:{ mode:'caller-key',key:'fresh-after-restore' },expectedFormatEpoch:state.control[0].epoch }));
                    let stale=false; try { runtime.apply(fresh,binding); } catch(error) { stale=error.code==='stale-storage-currentness'; }
                    assert(stale && state.storage.generation!==binding.generation && state.storage.nonce!==binding.nonce,'restore-stale-generation-command-not-rejected');
                    assert(state.control.every(row=>row.first_write===1),'restore-lost-entire-core-latch');
                    productionFixtures.push({ fixture:'restored-generation-command-fence',scope:'private-native-restore-generation',fiction:'older-snapshot',currentness:'rotated',consumedCommand:'retained-displaced-outcome',staleGenerationCommand:'rejected',firstWriteLatch:'retained-all-core' });
                } finally { restored.close(); }
            }
            const prepare=db.prepare.bind(db); let pageQueries=0,page;
            db.prepare=sql=>{ pageQueries++; return prepare(sql); };
            try { page=await measure('boundedReadMs',()=>new CanonicalRepository(db,binding.campaignId,new CampaignRepository(db)).page({ limit:25 })); } finally { db.prepare=prepare; }
            const plan=db.prepare('EXPLAIN QUERY PLAN SELECT id FROM turns WHERE campaign=? AND accepted_commit>? ORDER BY accepted_commit LIMIT 25').all(binding.campaignId,0).map(row=>row.detail);
            assert(page.rows.length===Math.min(count+(count===10?1:0),25),'unbounded-read');
            const walBytes=stat(file+'-wal'),databaseBytes=stat(file);
            db.pragma('wal_checkpoint(PASSIVE)'); const walAfterCheckpointBytes=stat(file+'-wal');
            results.push({ fixture:name,turns:count,typedImport:'verified',shadowDivergence:'blocked',unverifiedCutover:'blocked',detachedSqlControlCutover:'coherent',precutoverArtifact:'restored-original-unavailable',cutoverArtifact:'restored-original-unavailable',privatePrewriteRollback:rollbackBeforeWrite,latches:core.map(row=>({ domain:row.domain,epoch:row.epoch,latch:row.first_write })),firstMutation:'accepted',historicalReplay:'duplicate',postwriteRollback:'prohibited',boundedRows:page.rows.length,indexedQueryPlan:plan,visibleHashes:page.rows.map(row=>row.hash) });
            measurements.push({ fixture:name,turns:count,timingsMs:timings,walBytes,databaseBytes,walAfterCheckpointBytes,normalPageLimit:25,normalPageQueryCount:pageQueries,notes:'Native repository rehearsal; no production HTTP routing, full acceptance latency or physical write amplification measured.' });
        } finally {
            if (db?.open) db.close();
            if (path.dirname(root)!==os.tmpdir() || !path.basename(root).startsWith('phase4-authority-eval-')) throw new Error('unsafe-evaluator-cleanup');
            fs.rmSync(root,{ recursive:true,force:true });
        }
    }
    productionFixtures.push(await evaluateRecordedShadowAcceptance());
    const host=await evaluateHostConversion(assert); productionFixtures.push(host.projection);
    measurements.push({ fixture:host.projection.fixture,timingsMs:host.timingsMs,notes:'Mounted host conversion, two restricted native restore proofs, full public SQL acceptance/reconciliation and live backup proof; no model/vector work and no universal thresholds.' });
    const rollback=await evaluateHostRollback(assert); productionFixtures.push(rollback.projection);
    measurements.push({ fixture:rollback.projection.fixture,timingsMs:rollback.timingsMs,notes:'Mounted higher-epoch rollback/adopted-legacy acceptance/re-shadow/re-cutover, older-snapshot restore with displaced public receipt replay, and native first-write retirement; native proofs use production-router reopen with original paths denied. No universal thresholds.' });
    const empty=await evaluateEmptyCampaign(assert); productionFixtures.push(empty.projection);
    measurements.push({ fixture:empty.projection.fixture,timingsMs:empty.timingsMs,notes:'Mounted direct SQL genesis/native isolated proof, first-draft whole-core latch, shared public acceptance and bounded Story reopen; no model/vector work or universal thresholds.' });
    productionFixtures.push(await evaluateSchemaUpgrade(assert));
    productionFixtures.push(await evaluatePortableLifecycle(assert));
    const deleted=await evaluateDeleteRecreate(assert); productionFixtures.push(deleted.projection);
    measurements.push({ fixture:deleted.projection.fixture,timingsMs:deleted.timingsMs,notes:'Mounted currentness-bound deletion/native proof/quarantine and fresh-identity recreation; tombstones round-trip through native artifacts and restricted production-router reopen. No universal thresholds.' });
    const blockers=await evaluateHistoryBlockers(assert);
    productionFixtures.push(blockers);
    productionFixtures.push({ fixture:'configured-private-root-protection',C2:await verifyPrivateRoots(assert) });
    const smokeFile=path.join(output,'live-smoke.json'),completion=deriveAuthorityCompletion({ fixtures:results,productionFixtures,closure:loadClosureEvidence(),liveSmoke:fs.existsSync(smokeFile)?JSON.parse(fs.readFileSync(smokeFile,'utf8')):null });
    return { suite:'phase-4-authority-v1',scope:'repository-foundations-mounted-gameplay-host-lifecycle-portability-and-cited-exports',status:'PASS_FOR_DECLARED_SCOPE',...completion,productionCutoverEnabled:false,identityNormalization:'Generated identity/storage values omitted; exact visible hashes, owners, epochs, latch flags and query plans retained.',realCampaignsUsed:false,providersUsed:false,vectorsUsed:false,fixtures:results,productionFixtures };
}
const first=await run();
if (process.argv.includes('--repeat')) { const second=await run(); assert(encoded(first)===encoded(second),'phase4-projection-not-byte-stable'); }
fs.writeFileSync(path.join(output,'authority.json'),encoded(first));
fs.writeFileSync(path.join(output,'performance.json'),encoded({ suite:first.suite,node:process.version,samples:measurements }));
console.log(`${first.suite}: ${first.status}; completion ${first.phase4Completion}; ${first.fixtures.length} repository fixtures + ${first.productionFixtures.length} additional scenarios; sha256 ${sha(encoded(first))}${process.argv.includes('--repeat')?'; BYTE_STABLE':''}`);

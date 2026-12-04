import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID,createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import express from 'express';
import request from 'supertest';
import { createStorageCatalog } from '../../server/services/canonicalAdoption/storageCatalog.js';
import { createAuthorityRouter } from '../../server/services/canonicalAuthority/router.js';
import { createAcceptanceCoordinator } from '../../server/services/acceptanceCoordinator.js';
import { createCanonicalAuthorityRoutes,rejectRetiredLegacyRoutes } from '../../server/routes/canonicalAuthority.js';
import { createAcceptanceRouter } from '../../server/routes/acceptance.js';
import { canonicalAcceptanceCandidate } from '@narrative/engine/contracts/canonicalDraftLifecycle';
import { canonical,storyHash } from '../../server/repositories/live/value.js';
import { registerCoreAuthority } from '../../server/lib/coreAuthorityBoundary.js';
import { readJson,writeJson } from '../../server/lib/fileStore.js';
import { acquireLease,assertOwnedLease } from '../../server/lib/dataDirectoryLease.js';
import { publishWholeCoreReadiness } from '../../server/services/canonicalAuthority/readiness.js';

const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const groups=['stakes','prologue','pressure','location','agency','repression','bookkeeping','travel','compute'];
/** Disposable evaluator layout. SQL control/cutover/proofs are prepared by the
 * caller; this exercises mounted production gameplay, not the unfinished public
 * conversion command. Never accepts the application's configured DATA_DIR. */
export async function evaluateProductionAuthority({ dataRoot,file,binding,remainders,snapshot,preProof,cutoverProof,assert }) {
    binding=Object.fromEntries(['campaignId','adoptionDigest','incarnation','generation','nonce'].map(key=>[key,binding[key]]));
    const root=path.resolve(dataRoot),workspace=path.dirname(root);
    if(path.dirname(workspace)!==path.resolve(os.tmpdir()) || !path.basename(workspace).startsWith('phase4-authority-eval-') || path.basename(root)!=='data' || path.resolve(file)!==path.join(workspace,'live.sqlite')) throw new Error('production-evaluator-requires-disposable-root');
    const directory=path.join(root,'campaigns'),sourceFiles=fs.readdirSync(directory).sort();
    const evidence=sourceFiles.map(name=>[name,hash(fs.readFileSync(path.join(directory,name)))]);
    const catalog=createStorageCatalog(root); catalog.classifyLegacy('synthetic'); catalog.classifyLegacy('never-converted');
    const legacyFile=path.join(directory,'never-converted.state.json'); fs.writeFileSync(legacyFile,JSON.stringify({ context:{ worldDay:1 },messages:[] }));
    catalog.replace(catalog.read().version,entries=>entries.map(entry=>entry.storageKey==='synthetic'?{ ...entry,...binding,rootKey:'evaluator',phase:'adopting' }:entry));
    const campaignRoot=path.join(root,'live-campaigns/evaluator'),generationRoot=path.join(campaignRoot,'generations',binding.generation),liveFile=path.join(generationRoot,'campaign.sqlite');
    fs.mkdirSync(path.join(generationRoot,'legacy'),{ recursive:true });
    fs.renameSync(file,liveFile);
    fs.writeFileSync(path.join(generationRoot,'legacy/remainders.json'),canonical(remainders));
    fs.mkdirSync(path.join(generationRoot,'evidence')); fs.cpSync(snapshot,path.join(generationRoot,'evidence/initial'),{ recursive:true });
    fs.writeFileSync(path.join(campaignRoot,'campaign.json'),canonical({ format:'live-campaign-v1',...binding }));
    catalog.replace(catalog.read().version,entries=>entries.map(entry=>entry.storageKey==='synthetic'?{ ...entry,phase:'ready' }:entry));
    const lease=acquireLease(root,'application-server'),authority=createAuthorityRouter({ dataRoot:root }),release=registerCoreAuthority(directory,authority),timings={};
    const app=express(); app.use(express.json()); app.use('/api/campaigns/:id',rejectRetiredLegacyRoutes(authority)); app.use(createCanonicalAuthorityRoutes(authority));
    const coordinator=createAcceptanceCoordinator({ directory,authorityDirectory:path.join(root,'authority'),authorityRouter:authority }); app.use(createAcceptanceRouter(coordinator,authority));
    const storage=Object.fromEntries(['campaignId','incarnation','generation','nonce'].map(key=>[key,binding[key]]));
    async function call(method,url,body) {
        const response=await request(app)[method]('/api/campaigns/synthetic'+url).set('X-Phase4-Storage',encodeURIComponent(JSON.stringify(storage))).send(body);
        assert(response.status===200,`production-http-${method}-${url}:${response.status}:${response.body.code ?? 'unexpected'}`); return response.body;
    }
    async function measured(label,action) { const start=performance.now(),result=await action(); timings[label]=Math.round((performance.now()-start)*1000)/1000; return result; }
    function blocked(action,code) { let rejected=false; try { action(); } catch(error) { rejected=code?error.code===code:true; } assert(rejected,'production-expected-rejection:'+code); }
    try {
        publishWholeCoreReadiness({ generationRoot,binding,sourceDigest:JSON.parse(fs.readFileSync(path.join(snapshot,'manifest.json'),'utf8')).digest,preProof,cutoverProof,assertCurrent:()=>assertOwnedLease(lease,root,'application-server') });
        assert(authority.resolve('synthetic').firstWrite===false,'production-cutover-already-latched');
        const state=authority.projection('synthetic').state;
        await authority.saveState('synthetic',{ requestId:randomUUID(),state:{ ...state,context:{ ...state.context,characterProfileData:{ ...state.context.characterProfileData,hp:{ current:10,max:10,displayNote:'Updated annotation' } } },messages:[...state.messages,{ id:'eval-user',role:'user',content:'Wait at the gate.',timestamp:1 },{ id:'eval-assistant',role:'assistant',content:'',timestamp:2 }] } },authority.stateToken('synthetic'));
        assert(authority.resolve('synthetic').firstWrite===false,'production-remainder-save-latched');
        const hp=authority.projection('synthetic').state.context.characterProfileData.hp;
        assert(hp.current===10 && hp.max===10 && hp.displayNote==='Updated annotation' && hp.presentation.color==='red','production-mixed-health-split-lost-fields');
        const begun=await call('post','/lifecycle',{ action:'begin',transitionId:randomUUID(),kind:'initial',profileId:'constrained-local-v1',sourceMessageId:'eval-user',assistantMessageId:'eval-assistant',archivedUserText:'Wait at the gate.' });
        assert(authority.resolve('synthetic').firstWrite===true && authority.resolve('synthetic').stage==='retired','production-first-draft-did-not-retire');
        const text='  Exact mounted SQL Story — 雪.\n';
        const finished=await call('post','/lifecycle',{ action:'finish',transitionId:randomUUID(),setId:begun.document.activeSetId,attemptId:begun.attempt.id,status:'completed',text,expectedVersion:begun.version });
        const set=finished.document.sets.find(row=>row.id===finished.document.activeSetId),candidate=canonicalAcceptanceCandidate(set,text);
        const prepared=await measured('prepareMs',()=>call('post','/acceptance/prepare',{ candidate,storageToken:storage }));
        const commit={ ticketId:prepared.ticketId,command:prepared.command,bundle:{ groups,contextPatch:{ worldDay:2 } } };
        const accepted=await measured('acceptanceWithResidualReconciliationMs',()=>call('post','/acceptance/commit',commit));
        await call('post','/acceptance/acknowledge',{ logicalKey:accepted.logicalKey,head:accepted.outcome.head });
        assert(authority.projection('synthetic').state.context.worldDay===2,'production-residual-not-reconciled');
        const changed=await request(app).post('/api/campaigns/synthetic/acceptance/commit').send({ ...commit,bundle:{ ...commit.bundle,changed:true } });
        assert(changed.status===409 && changed.body.code==='idempotency-key-reused','production-semantic-reuse-not-blocked');
        authority.close();
        const page=await measured('restartBoundedReadMs',()=>call('get','/story?limit=25'));
        assert(page.rows.at(-1).text===text && page.rows.at(-1).hash===storyHash(text),'production-exact-story-reopen-failed');
        const duplicate=await call('post','/acceptance/prepare',{ candidate,storageToken:{ nonce:'stale' } });
        assert(duplicate.status==='duplicate' && canonical(duplicate.outcome)===canonical(accepted.outcome),'production-historical-retry-failed');
        blocked(()=>readJson(path.join(directory,'synthetic.state.json'),{}),'legacy-core-access-retired');
        blocked(()=>writeJson(path.join(directory,'synthetic.state.json'),{}),'legacy-core-access-retired');
        const raw=await request(app).put('/api/campaigns/synthetic/state').send({ context:{} });
        assert(raw.status===409 && raw.body.code==='raw-adopted-core-replacement-rejected','production-raw-replacement-not-blocked');
        assert(authority.resolve('never-converted').selection==='legacy','unconverted-campaign-owner-changed');
        writeJson(legacyFile,{ context:{ worldDay:2 },messages:[] });
        assert(readJson(legacyFile,{}).context.worldDay===2,'unconverted-legacy-save-broken');
        const exported=await measured('exportMs',()=>authority.exportStory('synthetic'));
        assert(fs.readFileSync(exported.file,'utf8').includes(text),'production-export-changed-prose');
        authority.close(); fs.renameSync(liveFile,liveFile+'.unavailable');
        try { blocked(()=>authority.resolve('synthetic'),'adopted-db-missing'); } finally { fs.renameSync(liveFile+'.unavailable',liveFile); }
        fs.renameSync(liveFile,liveFile+'.unavailable'); fs.writeFileSync(liveFile,'Invalid SQLite database');
        try { blocked(()=>authority.resolve('synthetic')); } finally { authority.close(); fs.unlinkSync(liveFile); fs.renameSync(liveFile+'.unavailable',liveFile); }
        const catalogFile=path.join(root,'authority/storage-bindings.json'); fs.renameSync(catalogFile,catalogFile+'.unavailable');
        try { blocked(()=>authority.resolve('synthetic'),'missing-adopted-catalog'); } finally { fs.renameSync(catalogFile+'.unavailable',catalogFile); }
        assert(canonical(sourceFiles.map(name=>[name,hash(fs.readFileSync(path.join(directory,name)))]))===canonical(evidence),'production-source-bytes-changed');
        return { projection:{ fixture:'mounted-production-authority',conversion:'repository-prepared-disposable-generation',cutoverLatch:false,mixedHealthFields:'annotations-preserved-without-core-latch',firstDraft:'whole-core-retired',acceptance:'shared-public-coordinator-sql',residual:'reconciled',exactStoryHash:storyHash(text),historicalRetry:'duplicate-after-reopen',changedSemanticIdentity:'rejected',legacyCoreRead:'rejected',legacyCoreWrite:'rejected',rawReplacement:'rejected',neverConvertedLegacy:'existing-read-write-path',missingDb:'blocked',corruptDb:'blocked',missingCatalog:'blocked',sourceBytes:'unchanged',modelCalls:0,vectorCalls:0 },timingsMs:timings };
    } finally { authority.close(); release(); lease.release(); fs.renameSync(liveFile,file); }
}

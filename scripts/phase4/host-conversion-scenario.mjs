import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import express from 'express';
import request from 'supertest';
import { createCampaignFreeze } from '../../server/services/canonicalAuthority/campaignFreeze.js';
import { createAuthorityRouter } from '../../server/services/canonicalAuthority/router.js';
import { createShadowLifecycle } from '../../server/services/canonicalAuthority/shadowLifecycle.js';
import { createShadowLifecycleRoutes } from '../../server/routes/canonicalShadowLifecycle.js';
import { createGenerationRestore } from '../../server/services/canonicalAuthority/generationRestore.js';
import { createCanonicalRestoreRoutes } from '../../server/routes/canonicalRestore.js';
import { createCampaignFreezeRoutes,campaignFreezeRequestScope } from '../../server/routes/campaignFreeze.js';
import { createCanonicalAuthorityRoutes,rejectRetiredLegacyRoutes } from '../../server/routes/canonicalAuthority.js';
import { createAcceptanceCoordinator } from '../../server/services/acceptanceCoordinator.js';
import { createAcceptanceRouter } from '../../server/routes/acceptance.js';
import { canonicalAcceptanceCandidate } from '@narrative/engine/contracts/canonicalDraftLifecycle';
import { acquireLease } from '../../server/lib/dataDirectoryLease.js';
import { registerCoreAuthority } from '../../server/lib/coreAuthorityBoundary.js';
import { writeJson } from '../../server/lib/fileStore.js';
import { canonical,hash,storyHash } from '../../server/repositories/live/value.js';
import { proveLiveRecoveryArtifact } from '../../server/services/canonicalAuthority/isolatedProof.js';
import { createContinuationImport } from '../../server/services/canonicalAuthority/continuationImport.js';

/** Only an existing, disposable legacy-format fixture. This does not implement
 * or simulate the separate new-empty direct SQL initialization requirement. */
export async function evaluateHostConversion(assert) {
    const workspace=fs.mkdtempSync(path.join(os.tmpdir(),'phase4-host-authority-eval-')),dataRoot=path.join(workspace,'data'),directory=path.join(dataRoot,'campaigns'),timings={};
    fs.mkdirSync(directory,{ recursive:true });
    const stateFile=path.join(directory,'existing.state.json');
    const write=(suffix,value)=>fs.writeFileSync(path.join(directory,'existing'+suffix),JSON.stringify(value));
    write('.json',{ id:'existing',name:'Existing legacy fixture' });
    write('.state.json',{ context:{ worldDay:1,playerCharacter:{ id:'pc',name:'Player',condition:'healthy' },characterProfileData:{ name:'Player',hp:{ current:12,max:20,displayNote:'retain HP note' },mp:3 },currentPlaceId:'inn',currentFeature:'entry',inventoryItems:[{ id:'coin',name:'Coin',qty:2,notes:'retain item note' }] },messages:[],onStageNpcIds:['keeper'] });
    write('.npcs.json',[{ id:'keeper',name:'Keeper',aliases:'',condition:'healthy',goals:'Retain noncore goal' }]);
    write('.locations.json',[{ id:'inn',name:'Inn',aliases:'',description:'Retain place description' }]);
    const lease=acquireLease(dataRoot,'application-server'),freeze=createCampaignFreeze({ dataRoot });
    const authority=createAuthorityRouter({ dataRoot,guardWrite:id=>freeze.assertWrite(id),recoveryFence:(id,token)=>freeze.assertFrozen(id,token),admissionFence:id=>freeze.openFence(id) });
    const release=registerCoreAuthority(directory,authority),lifecycle=createShadowLifecycle({ dataRoot,lifetimeLease:lease,authority,freeze,cutoverEnabled:true }),requestId=randomUUID(),proofWorkspaces=[];
    const app=express(); app.use(express.json()); app.use(createCampaignFreezeRoutes({ freeze,directory,authority })); app.use(createShadowLifecycleRoutes(lifecycle));
    app.use(createCanonicalRestoreRoutes({ authority,lifecycle:createGenerationRestore({ dataRoot,lifetimeLease:lease,authority,freeze }) }));
    app.use('/api/campaigns/:id',campaignFreezeRequestScope(freeze)); app.use(createCanonicalAuthorityRoutes(authority)); app.use('/api/campaigns/:id',rejectRetiredLegacyRoutes(authority));
    const coordinator=createAcceptanceCoordinator({ directory,authorityDirectory:path.join(dataRoot,'authority'),authorityRouter:authority }); app.use(createAcceptanceRouter(coordinator,authority));
    async function call(method,suffix,body,{ expected=200,headers={} }={}) {
        let pending=request(app)[method]('/api/campaigns/existing'+suffix);
        for(const [key,value] of Object.entries(headers)) pending=pending.set(key,value);
        const response=await pending.send(body); assert(response.status===expected,`host-http-${method}-${suffix}:${response.status}:${response.body.code ?? 'unexpected'}`); return response.body;
    }
    async function measured(label,action) { const start=performance.now(),result=await action(); timings[label]=Math.round((performance.now()-start)*1000)/1000; return result; }
    try {
        const preview=await measured('previewImportVerifyMs',()=>call('post','/authority/preview',{ requestId }));
        assert(preview.report.adoptedFields.length>0 && preview.report.identityMappings.length>0,'host-preview-mapping-report-missing');
        await call('post','/authority/shadow',{ requestId,previewDigest:preview.report.digest });
        assert(authority.resolve('existing').selection==='legacy','host-shadow-selected-sql');
        const changed=JSON.parse(fs.readFileSync(stateFile,'utf8')); changed.context.worldDay=3; writeJson(stateFile,changed);
        assert(!authority.observeShadow('existing').ready,'host-shadow-notification-gap-unobserved');
        for(const session of ['renderer-one','renderer-two']) await call('post','/authority/session',{ session });
        const frozen=await call('post','/authority/freeze/prepare',{});
        await call('post','/authority/freeze/acknowledge',{ session:'renderer-one',token:frozen.token,drained:true });
        await call('post','/authority/prepare',{ requestId,freezeToken:frozen.token },{ expected:409 });
        await call('post','/authority/freeze/acknowledge',{ session:'renderer-two',token:frozen.token,drained:true });
        const prepared=await measured('finalFreezeCaptureRefreshVerifyMs',()=>call('post','/authority/prepare',{ requestId,freezeToken:frozen.token }));
        assert(prepared.phase==='prepared' && prepared.authority.firstWrite===false,'host-final-preparation-invalid');
        const sourceHashes=fs.readdirSync(directory).map(name=>[name,hash(fs.readFileSync(path.join(directory,name)))]);
        const converted=await measured('cutoverBothNativeProofsPublicationMs',()=>call('post','/authority/convert',{ requestId,freezeToken:frozen.token }));
        assert(converted.phase==='ready' && converted.authority.selection==='sqlite' && !converted.authority.firstWrite,'host-cutover-latched-or-closed');
        const operation=JSON.parse(fs.readFileSync(path.join(dataRoot,'authority/campaign-operations/existing',requestId,'operation.json'),'utf8'));
        proofWorkspaces.push(operation.cutover.preProofWorkspace,operation.cutover.cutoverProofWorkspace);
        const token=authority.stateToken('existing'),epoch=freeze.inspect('existing').epoch,headers={ 'X-Campaign-Session':'renderer-one','X-Campaign-Writer-Epoch':String(epoch),'X-Phase4-Storage':encodeURIComponent(JSON.stringify({ campaignId:token.campaignId,...token.storage })) };
        const state=authority.hydrate('existing').state;
        await call('post','/core/state-save',{ requestId:randomUUID(),state:{ ...state,messages:[{ id:'user',role:'user',content:'Cross the gate.',timestamp:1 },{ id:'assistant',role:'assistant',content:'',timestamp:2 }] } },{ headers:{ ...headers,'X-Phase3-State-Token':encodeURIComponent(JSON.stringify(token)) } });
        assert(!authority.resolve('existing').firstWrite,'host-noncore-working-cache-latched');
        const begun=await call('post','/lifecycle',{ action:'begin',transitionId:randomUUID(),kind:'initial',profileId:'constrained-local-v1',sourceMessageId:'user',assistantMessageId:'assistant',archivedUserText:'Cross the gate.' },{ headers });
        assert(authority.resolve('existing').firstWrite && authority.resolve('existing').domains.every(row=>row.stage==='retired'),'host-first-draft-did-not-retire-all-core');
        const text='  Exact host-converted Story — 雪.\n',finished=await call('post','/lifecycle',{ action:'finish',transitionId:randomUUID(),setId:begun.document.activeSetId,attemptId:begun.attempt.id,status:'completed',text,expectedVersion:begun.version },{ headers });
        const candidate=canonicalAcceptanceCandidate(finished.document.sets.find(row=>row.id===finished.document.activeSetId),text),accept=await call('post','/acceptance/prepare',{ candidate },{ headers });
        const body={ ticketId:accept.ticketId,command:accept.command,bundle:{ groups:['stakes','prologue','pressure','location','agency','repression','bookkeeping','travel','compute'],contextPatch:{ characterProfileData:{ ...accept.state.context.characterProfileData,hp:{ ...accept.state.context.characterProfileData.hp,current:10 } },inventoryItems:accept.state.context.inventoryItems.map(row=>({ ...row,qty:1 })),currentFeature:'gate',worldDay:4 },npcs:accept.npcs.map(row=>({ ...row,condition:'wounded' })) } };
        const accepted=await measured('fullAcceptanceAndResidualReconciliationMs',()=>call('post','/acceptance/commit',body,{ headers }));
        await call('post','/acceptance/acknowledge',{ logicalKey:accepted.logicalKey,head:accepted.outcome.head },{ headers });
        authority.close(); const page=await measured('restartBoundedReadMs',()=>call('get','/story?limit=25'));
        assert(page.rows.length===1 && page.rows[0].text===text && page.rows[0].hash===storyHash(text),'host-reopen-visible-story-changed');
        const projection=authority.hydrate('existing').state;
        assert(projection.context.characterProfileData.hp.current===10 && projection.context.characterProfileData.hp.displayNote==='retain HP note' && projection.context.inventoryItems[0].qty===1 && projection.context.worldDay===4,'host-critical-residual-parity-failed');
        assert(authority.readFamily('existing','npcs')[0].condition==='wounded','host-npc-condition-not-committed');
        const duplicate=await call('post','/acceptance/prepare',{ candidate,storageToken:{ nonce:'stale' } },{ headers }); assert(duplicate.status==='duplicate' && canonical(duplicate.outcome)===canonical(accepted.outcome),'host-historical-replay-failed');
        await call('post','/acceptance/commit',{ ...body,bundle:{ ...body.bundle,changed:true } },{ expected:409,headers });
        const backup=await measured('liveNativeBackupMs',()=>call('post','/backup',{ label:'Evaluator generation',isAuto:false,trigger:'manual' },{ headers }));
        const artifact=path.join(dataRoot,'backups/canonical',token.storage.incarnation,backup.artifactKey),proof=await measured('liveBackupIsolatedRestoreMs',()=>proveLiveRecoveryArtifact({ backup:artifact,unavailableRoots:[dataRoot],forbiddenRoots:[process.cwd()] })); proofWorkspaces.push(proof.workspace);
        assert(proof.proof.status==='verified','host-live-backup-proof-failed');
        const copyId=randomUUID(),copyLifecycle=createContinuationImport({ dataRoot,lifetimeLease:lease,authority,enabled:true });
        await copyLifecycle.importCopy('existing-copy',{ requestId:copyId,backup:artifact });
        const copyReceipt=JSON.parse(fs.readFileSync(path.join(dataRoot,'authority/continuation-operations/existing-copy',copyId,'operation.json'),'utf8'));
        proofWorkspaces.push(copyReceipt.preWorkspace,copyReceipt.restoreWorkspace);
        assert(authority.resolve('existing-copy').storage.campaignId!==authority.resolve('existing').storage.campaignId,'host-adopted-copy-reused-campaign');
        assert(authority.readStory('existing-copy',{ limit:25 }).rows[0].hash===storyHash(text),'host-adopted-copy-story-changed');
        const copiedState=authority.hydrate('existing-copy').state;
        assert(copiedState.context.characterProfileData.hp.current===10 && copiedState.context.inventoryItems[0].qty===1 && authority.readFamily('existing-copy','npcs')[0].condition==='wounded','host-adopted-copy-fields-changed');
        const displacedToken=authority.stateToken('existing'),displacedState=authority.hydrate('existing').state,displacedRequest={ requestId:randomUUID(),state:{ ...displacedState,context:{ ...displacedState.context,characterProfileData:{ ...displacedState.context.characterProfileData,hp:{ ...displacedState.context.characterProfileData.hp,current:6 } } } } };
        await call('post','/core/state-save',displacedRequest,{ headers:{ ...headers,'X-Phase3-State-Token':encodeURIComponent(JSON.stringify(displacedToken)) } });
        const restoreFreeze=await call('post','/authority/freeze/prepare',{});
        for(const session of ['renderer-one','renderer-two']) await call('post','/authority/freeze/acknowledge',{ session,token:restoreFreeze.token,drained:true });
        await call('post','/authority/freeze/seal',{ token:restoreFreeze.token });
        const restoreId=randomUUID(),restored=await measured('productionRestoreBothProofsPublicationMs',()=>call('post','/backups/'+backup.timestamp+'/restore',{ requestId:restoreId,freezeToken:restoreFreeze.token,storage:authority.resolve('existing').storage }));
        const restoredReceipt=JSON.parse(fs.readFileSync(path.join(dataRoot,'authority/restore-operations/existing',restoreId,'operation.json'),'utf8'));
        proofWorkspaces.push(restoredReceipt.preWorkspace,restoredReceipt.restoreWorkspace);
        assert(restored.operation.stage==='ready' && restored.operation.firstWrite && authority.resolve('existing').stage==='retired','host-restoration-cleared-latch-or-closed');
        const restoredToken=authority.stateToken('existing'),newHeaders={ ...headers,'X-Campaign-Writer-Epoch':String(freeze.inspect('existing').epoch) };
        assert(restoredToken.storage.generation!==displacedToken.storage.generation && restoredToken.storage.nonce!==displacedToken.storage.nonce,'host-restore-currentness-not-rotated');
        assert(authority.hydrate('existing').state.context.characterProfileData.hp.current===10,'host-restore-did-not-restore-snapshot-fiction');
        const displacedReplay=await call('post','/core/state-save',displacedRequest,{ headers:{ ...newHeaders,'X-Phase3-State-Token':encodeURIComponent(JSON.stringify(displacedToken)) } });
        assert(displacedReplay.status==='duplicate' && authority.hydrate('existing').state.context.characterProfileData.hp.current===10,'host-restore-displaced-command-reapplied');
        await call('post','/core/state-save',{ ...displacedRequest,requestId:randomUUID() },{ expected:409,headers:{ ...newHeaders,'X-Phase3-State-Token':encodeURIComponent(JSON.stringify(displacedToken)) } });
        authority.close(); assert(authority.readStory('existing',{ limit:25 }).rows[0].hash===storyHash(text),'host-restored-story-reopen-changed');
        assert(canonical(sourceHashes)===canonical(fs.readdirSync(directory).map(name=>[name,hash(fs.readFileSync(path.join(directory,name)))])),'host-frozen-source-bytes-changed');
        assert(!fs.existsSync(path.join(directory,'existing.drafts.json')) && !fs.existsSync(path.join(directory,'existing.acceptance.json')),'host-created-legacy-operational-journals');
        return { projection:{ fixture:'mounted-host-conversion',source:'existing-legacy-format-fixture',preview:'field-mapping-and-source-versions',shadow:'legacy-owned-dirty-gap-detected',freeze:'two-explicit-session-acknowledgements',finalCapture:'fresh-host-frozen-typed-refresh-and-compare',preArtifact:'native-restored-original-source-denied',cutover:'whole-core-higher-epoch-new-generation',cutoverLatch:false,cutoverArtifact:'native-restored-original-source-denied',readiness:'immutable-sql-and-external-proof-binding',firstDraft:'all-core-latch-and-retirement',acceptance:'shared-public-coordinator-exact-critical-group',exactStoryHash:storyHash(text),reopen:'bounded-sql-story-read',replay:'original-outcome',changedSemanticIdentity:'rejected',legacyOperationalJournals:'frozen-absence',liveBackup:'coherent-native-generation',liveBackupRestore:'verified-isolated-artifact',productionRestore:'older-fiction-new-currentness-both-native-proofs',restoredLatch:'retained-retired-all-core',displacedCommand:'original-outcome-without-reapplication',staleRestoredGenerationCommand:'rejected',restoredStory:'exact-hash-after-reopen',sourceBytes:'unchanged',modelCalls:0,vectorCalls:0 },timingsMs:timings };
    } finally {
        authority.close(); release(); lease.release();
        for(const target of proofWorkspaces) {
            if(path.dirname(path.resolve(target))!==path.resolve(os.tmpdir()) || !path.basename(target).startsWith('phase4-isolated-proof-')) throw new Error('unsafe-evaluator-proof-cleanup');
            fs.rmSync(target,{ recursive:true,force:true });
        }
        if(path.dirname(workspace)!==path.resolve(os.tmpdir()) || !path.basename(workspace).startsWith('phase4-host-authority-eval-')) throw new Error('unsafe-host-evaluator-cleanup');
        fs.rmSync(workspace,{ recursive:true,force:true });
    }
}

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import express from 'express';
import request from 'supertest';
import { acquireLease } from '../../server/lib/dataDirectoryLease.js';
import { createCampaignFreeze } from '../../server/services/canonicalAuthority/campaignFreeze.js';
import { createAuthorityRouter } from '../../server/services/canonicalAuthority/router.js';
import { createEmptyCampaignLifecycle } from '../../server/services/canonicalAuthority/emptyCampaign.js';
import { createCanonicalEmptyCampaignRoutes } from '../../server/routes/canonicalEmptyCampaign.js';
import { createCanonicalAuthorityRoutes } from '../../server/routes/canonicalAuthority.js';
import { createCampaignFreezeRoutes,campaignFreezeRequestScope } from '../../server/routes/campaignFreeze.js';
import { createAcceptanceCoordinator } from '../../server/services/acceptanceCoordinator.js';
import { createAcceptanceRouter } from '../../server/routes/acceptance.js';
import { canonicalAcceptanceCandidate } from '@narrative/engine/contracts/canonicalDraftLifecycle';
import { canonical } from '../../server/repositories/live/value.js';

export async function evaluateEmptyCampaign(assert) {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'phase4-empty-eval-')),directory=path.join(root,'campaigns'),timings={};
    fs.mkdirSync(directory); const source=Buffer.from('{"id":"old","name":"Never converted"}'); fs.writeFileSync(path.join(directory,'old.json'),source);
    const lease=acquireLease(root,'application-server'),freeze=createCampaignFreeze({ dataRoot:root });
    const authority=createAuthorityRouter({ dataRoot:root,guardWrite:id=>freeze.assertWrite(id),admissionFence:id=>freeze.openFence(id),recoveryFence:(id,token)=>freeze.assertFrozen(id,token) });
    const lifecycle=createEmptyCampaignLifecycle({ dataRoot:root,lifetimeLease:lease,authority,freeze,enabled:true });
    const app=express(); app.use(express.json()); app.use(createCanonicalEmptyCampaignRoutes(lifecycle)); app.use(createCampaignFreezeRoutes({ freeze,directory,authority }));
    app.use('/api/campaigns/:id',campaignFreezeRequestScope(freeze)); app.use(createCanonicalAuthorityRoutes(authority));
    app.use(createAcceptanceRouter(createAcceptanceCoordinator({ directory,authorityRouter:authority }),authority));
    async function measured(name,action) { const start=performance.now(),result=await action(); timings[name]=Math.round((performance.now()-start)*1000)/1000; return result; }
    async function call(suffix,body,expected=200) {
        const token=authority.stateToken('new'),response=await request(app).post('/api/campaigns/new'+suffix).set('X-Campaign-Session','renderer').set('X-Campaign-Writer-Epoch',String(freeze.inspect('new').epoch)).set('X-Phase3-State-Token',encodeURIComponent(JSON.stringify(token))).set('X-Phase4-Storage',encodeURIComponent(JSON.stringify({ campaignId:token.campaignId,...token.storage }))).send(body);
        assert(response.status===expected,`empty-http-${suffix}:${response.body.code ?? response.status}`); return response.body;
    }
    try {
        const requestId=randomUUID(),created=await measured('newEmptyInitializationWithNativeProofMs',()=>request(app).post('/api/campaigns/new/authority/new-empty').send({ requestId,name:'Direct SQL campaign' }));
        assert(created.status===200 && created.body.stage==='ready','empty-initialization-failed');
        assert(authority.resolve('new').initialization==='new-empty' && !authority.resolve('new').firstWrite,'empty-initialization-latched');
        assert(authority.resolve('old').adopted===false && !fs.existsSync(path.join(root,'canonical-snapshots')),'empty-used-historical-import');
        freeze.register('new','renderer'); const initial=authority.hydrate('new').state;
        await call('/core/state-save',{ requestId:randomUUID(),state:{ ...initial,messages:[{ id:'user',role:'user',content:'Begin.',timestamp:1 },{ id:'assistant',role:'assistant',content:'',timestamp:2 }] } });
        assert(!authority.resolve('new').firstWrite,'empty-working-message-latched');
        const begun=await call('/lifecycle',{ action:'begin',transitionId:randomUUID(),kind:'initial',profileId:'constrained-local-v1',sourceMessageId:'user',assistantMessageId:'assistant',archivedUserText:'Begin.' });
        assert(authority.resolve('new').stage==='retired' && authority.resolve('new').firstWrite,'empty-draft-did-not-latch');
        const text='  Direct SQL genesis Story — 雪.\n',finished=await call('/lifecycle',{ action:'finish',transitionId:randomUUID(),setId:begun.document.activeSetId,attemptId:begun.attempt.id,status:'completed',text,expectedVersion:begun.version });
        const candidate=canonicalAcceptanceCandidate(finished.document.sets.find(row=>row.id===finished.document.activeSetId),text),binding=authority.resolve('new').storage,storageToken=Object.fromEntries(['campaignId','incarnation','generation','nonce'].map(key=>[key,binding[key]]));
        const prepared=await call('/acceptance/prepare',{ candidate,storageToken }),bundle={ groups:['stakes','prologue','pressure','location','agency','repression','bookkeeping','travel','compute'] };
        const accepted=await measured('newEmptyFullAcceptanceMs',()=>call('/acceptance/commit',{ ticketId:prepared.ticketId,command:prepared.command,bundle }));
        await call('/acceptance/acknowledge',{ logicalKey:accepted.logicalKey,head:accepted.outcome.head }); authority.close();
        const page=await measured('newEmptyReopenBoundedStoryMs',async()=>authority.readStory('new',{ limit:25 }));
        assert(page.rows.length===1 && page.rows[0].text===text && page.rows[0].hash===candidate.hash,'empty-reopen-story-changed');
        const repeated=await call('/acceptance/prepare',{ candidate,storageToken:{ nonce:'obsolete' } }); assert(repeated.status==='duplicate' && canonical(repeated.outcome)===canonical(accepted.outcome),'empty-replay-changed');
        const changed=await call('/acceptance/commit',{ command:prepared.command,bundle:{ groups:[] } },409); assert(changed.code==='idempotency-key-reused','empty-changed-semantics-not-rejected');
        assert(fs.readFileSync(path.join(directory,'old.json')).equals(source) && !fs.existsSync(path.join(directory,'new.state.json')),'empty-legacy-source-written');
        return { projection:{ fixture:'mounted-new-empty-sql-campaign',initialization:'direct-sql-no-historical-import',control:'whole-core-initialization-transaction-higher-epoch',recovery:'native-genesis-artifact-original-root-denied',initialLatch:false,firstMutation:'standalone-native-draft',firstWriteLatch:'all-core-retired',acceptance:'shared-public-coordinator',visibleHash:candidate.hash,replay:'original-outcome-after-reopen',changedSemantics:'rejected',normalStoryLimit:25,neverConvertedLegacy:'retained-original-path',sourceBytes:'unchanged',modelCalls:0,vectorCalls:0 },timingsMs:timings };
    } finally {
        authority.close(); lease.release();
        const receipt=path.join(root,'authority/empty-campaign-operations/new');
        if(fs.existsSync(receipt)) for(const key of fs.readdirSync(receipt)) {
            const operation=JSON.parse(fs.readFileSync(path.join(receipt,key,'operation.json'),'utf8'));
            for(const workspace of [operation.proofWorkspace,...(operation.recoveryWorkspaces ?? [])].filter(Boolean)) {
                if(path.dirname(path.resolve(workspace))!==path.resolve(os.tmpdir()) || !path.basename(workspace).startsWith('phase4-isolated-proof-')) throw new Error('unsafe-empty-proof-cleanup');
                fs.rmSync(workspace,{ recursive:true,force:true });
            }
        }
        if(path.dirname(root)!==path.resolve(os.tmpdir()) || !path.basename(root).startsWith('phase4-empty-eval-')) throw new Error('unsafe-empty-eval-cleanup'); fs.rmSync(root,{ recursive:true,force:true });
    }
}

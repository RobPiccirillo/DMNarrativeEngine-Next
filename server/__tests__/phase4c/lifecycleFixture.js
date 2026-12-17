import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { acquireLease } from '../../lib/dataDirectoryLease.js';
import { createCampaignFreeze } from '../../services/canonicalAuthority/campaignFreeze.js';
import { createAuthorityRouter } from '../../services/canonicalAuthority/router.js';
import { createEmptyCampaignLifecycle } from '../../services/canonicalAuthority/emptyCampaign.js';
import { createGenerationRestore } from '../../services/canonicalAuthority/generationRestore.js';
import { createContinuationImport } from '../../services/canonicalAuthority/continuationImport.js';
import { createCanonicalRestoreRoutes } from '../../routes/canonicalRestore.js';
import { createCanonicalContinuationRoutes } from '../../routes/canonicalContinuation.js';
import { createNarratorDirectionRoutes } from '../../routes/narratorDirection.js';
import { campaignFreezeRequestScope } from '../../routes/campaignFreeze.js';
import { createAcceptanceCoordinator } from '../../services/acceptanceCoordinator.js';
import { canonicalAcceptanceCandidate } from '@narrative/engine/contracts/canonicalDraftLifecycle';
import { createStorageCatalog } from '../../services/canonicalAdoption/storageCatalog.js';
import { openLiveCampaignDb } from '../../db/liveCampaignDb.js';

export function inspectNarratorLifecycle(root,id) {
    const entry=createStorageCatalog(root).inspect(id),db=openLiveCampaignDb({file:entry.dbFile,mode:'inspect-readonly'});
    try {
        return Object.fromEntries(['narrator_profiles','narrator_scope_state','narrator_directions','narrator_authority','command_outcomes','canonical_head','turns','turn_revisions','entities','entity_control','items','item_ownership','presence','health_resources','conditions'].map(table=>[table,db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]));
    } finally { db.close(); }
}
export async function narratorLifecycleFixture(boundary=()=>{},seed=true) {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'phase4c-lifecycle-')),lease=acquireLease(root,'application-server'),freeze=createCampaignFreeze({dataRoot:root});
    const authority=createAuthorityRouter({dataRoot:root,guardWrite:id=>freeze.assertWrite(id),admissionFence:id=>freeze.openFence(id),recoveryFence:(id,token)=>freeze.assertFrozen(id,token)});
    const restoration=createGenerationRestore({dataRoot:root,lifetimeLease:lease,authority,freeze,boundary}),continuation=createContinuationImport({dataRoot:root,lifetimeLease:lease,authority,enabled:true});
    const app=express(); app.use(express.json()); app.use(createCanonicalRestoreRoutes({authority,lifecycle:restoration})); app.use(createCanonicalContinuationRoutes(continuation)); app.use('/api/campaigns/:id',campaignFreezeRequestScope(freeze)); app.use(createNarratorDirectionRoutes(authority));
    if(!seed) return {root,lease,freeze,authority,app,close};
    await createEmptyCampaignLifecycle({dataRoot:root,lifetimeLease:lease,authority,freeze,enabled:true}).initialize('subject',{requestId:randomUUID(),name:'Narrator lifecycle fixture'});
    freeze.register('subject','renderer');
    const work=(category,fn)=>freeze.withRequest({campaign:'subject',session:'renderer',epoch:freeze.read('subject').epoch,category},fn);
    const storage=authority.resolve('subject').storage;
    const state=authority.hydrate('subject').state;
    await work('save',()=>authority.saveState('subject',{requestId:randomUUID(),state:{...state,messages:[{id:'u',role:'user',content:'Exact player action.'},{id:'a',role:'assistant',content:''}]}},authority.stateToken('subject')));
    const begun=await work('save',()=>authority.transitionDraft('subject',{action:'begin',transitionId:randomUUID(),kind:'initial',sourceMessageId:'u',assistantMessageId:'a',archivedUserText:'Exact player action.',profileId:'current'},storage));
    const text='  Exact accepted Story.\n';
    const finished=await work('save',()=>authority.transitionDraft('subject',{action:'finish',transitionId:randomUUID(),setId:begun.document.activeSetId,attemptId:begun.attempt.id,status:'completed',text,expectedVersion:begun.version},storage));
    const coordinator=createAcceptanceCoordinator({directory:path.join(root,'campaigns'),authorityRouter:authority}),candidate=canonicalAcceptanceCandidate(finished.document.sets[0],text);
    const ticket=await work('save',()=>coordinator.preflight('subject',candidate,Object.fromEntries(['campaignId','incarnation','generation','nonce'].map(key=>[key,storage[key]]))));
    const accepted=await work('save',()=>coordinator.commit('subject',{ticketId:ticket.ticketId,command:ticket.command,bundle:{groups:['stakes','prologue','pressure','location','agency','repression','bookkeeping','travel','compute']}}));
    await work('save',()=>coordinator.acknowledge('subject',accepted.logicalKey,accepted.outcome.head));
    async function command(operation,id='subject',suppliedStorage,suppliedBody) {
        const view=authority.readNarrator(id),body=suppliedBody ?? {requestId:randomUUID(),expectedContentVersion:view.snapshot.contentVersion,expectedScopeVersion:view.snapshot.scopeVersion,operation};
        const result=await request(app).post(`/api/campaigns/${id}/narrator/commands`).set('X-Campaign-Session','renderer').set('X-Campaign-Writer-Epoch',String(freeze.read(id).epoch)).set('X-Phase4-Storage',encodeURIComponent(JSON.stringify(suppliedStorage ?? view.source.storage))).send(body);
        return {result,body};
    }
    const profile=await command({type:'SetNarratorProfile',text:'Preserved profile.',classification:'narrator-guidance',confirmedNonFictional:true});
    if(profile.result.status!==200) throw new Error('fixture-profile-failed');
    for(const scope of ['next-turn','scene','session']) { const response=await command({type:'AddTemporaryDirection',text:'Exact '+scope+' direction.',scope,classification:'narrator-guidance',confirmedNonFictional:true}); if(response.result.status!==200) throw new Error('fixture-direction-failed'); }
    function prepare() {const prepared=freeze.prepare('subject');freeze.acknowledge('subject',{session:'renderer',token:prepared.token,drained:true});return prepared.token;}
    function close() {
        authority.close(); lease.release();
        const visit=directory=>{ if(!fs.existsSync(directory))return;for(const row of fs.readdirSync(directory,{withFileTypes:true})){const file=path.join(directory,row.name);if(row.isSymbolicLink())throw new Error('unsafe-lifecycle-symlink');if(row.isDirectory())visit(file);else if(row.name==='operation.json'){const record=JSON.parse(fs.readFileSync(file));for(const workspace of [record.proofWorkspace,record.preWorkspace,record.restoreWorkspace,...(record.recoveryWorkspaces ?? [])].filter(Boolean)){if(path.dirname(workspace)!==path.resolve(os.tmpdir())||!path.basename(workspace).startsWith('phase4-isolated-proof-'))throw new Error('unsafe-proof-cleanup');fs.rmSync(workspace,{recursive:true,force:true});}}} };
        visit(path.join(root,'authority'));
        if(path.dirname(root)!==path.resolve(os.tmpdir())||!path.basename(root).startsWith('phase4c-lifecycle-'))throw new Error('unsafe-lifecycle-cleanup');fs.rmSync(root,{recursive:true,force:true});
    }
    return {root,lease,freeze,authority,app,work,storage,profile,command,prepare,close};
}

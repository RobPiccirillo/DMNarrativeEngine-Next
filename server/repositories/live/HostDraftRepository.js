import { randomUUID } from 'node:crypto';
import { addCanonicalAttempt,finishCanonicalAttempt,sealCanonicalRevision,selectCanonicalRevision,interruptCanonicalAttempts } from '@narrative/engine/contracts/canonicalDraftLifecycle';
import { liveTransaction } from '../../db/liveCampaignDb.js';
import { advancePreparedDraftLifecycle } from '../../services/advanceDraftLifecycle.js';
import { MESSAGE_CORE_FIELDS } from './CoreSplitRepository.js';
import { DraftRepository } from './DraftRepository.js';
import { CampaignRepository } from './CampaignRepository.js';
import { CanonicalRepository } from './CanonicalRepository.js';
import { AuthorityRepository } from './AuthorityRepository.js';
import { createMutationService } from './MutationRepository.js';
import { strip } from '../../services/canonicalAdoption/fields.js';
import { canonical,hash,storyHash,fail } from './value.js';
import { NarratorRepository } from './NarratorRepository.js';
import { assertSafeCanonicalInput } from '../../services/canonicalAdoption/source.js';

const rules={ addAttempt:addCanonicalAttempt,finishAttempt:finishCanonicalAttempt,sealRevision:sealCanonicalRevision,selectRevision:selectCanonicalRevision,interruptAttempts:interruptCanonicalAttempts };
export class HostDraftRepository {
    constructor(db,campaign,{ guardWrite=()=>{} }={}) { this.db=db; this.campaign=campaign; this.guardWrite=guardWrite; this.allocator=new CampaignRepository(db); this.drafts=new DraftRepository(db,campaign); }
    inspect() {
        const active=this.db.prepare('SELECT id FROM draft_sets WHERE campaign=? AND active=1').get(this.campaign),storage=this.allocator.binding(),version=this.db.prepare('SELECT lifecycle_version FROM campaign_storage WHERE campaign=?').get(this.campaign).lifecycle_version;
        const sets=active?[this.drafts.load(active.id).set]:[];
        const pending=this.db.prepare("SELECT operation_key,status FROM acceptance_preparations WHERE campaign=? AND disposition='current' AND status='prepared' ORDER BY operation_key LIMIT 1").get(this.campaign);
        const unacknowledged=this.db.prepare("SELECT p.operation_key,o.result FROM acceptance_preparations p JOIN command_outcomes o ON o.campaign=p.campaign AND o.command_id=p.command_id WHERE p.campaign=? AND p.disposition='current' AND p.status='committed' ORDER BY p.operation_key").all(this.campaign).map(row=>({ logicalKey:row.operation_key,outcome:JSON.parse(row.result) }));
        const narratorScope=new NarratorRepository(this.db,this.campaign).scope();
        return { narratorVersion:{ contentVersion:narratorScope?.content_revision ?? 0,scopeVersion:narratorScope?.version ?? 0 },narratorBinding:active?new NarratorRepository(this.db,this.campaign).binding(active.id):null,managed:true,binding:'canonical-lifecycle-v1',head:new CanonicalRepository(this.db,this.campaign,this.allocator).head().token,version:`lifecycle-v1:${this.campaign}:${version}`,storage:{ campaignId:storage.campaignId,incarnation:storage.incarnation,generation:storage.generation,nonce:storage.nonce },document:{ schemaVersion:1,campaignId:this.campaign,activeSetId:active?.id ?? null,sets,conflicts:[] },pendingAcceptance:pending?{ logicalKey:pending.operation_key,status:pending.status }:null,unacknowledged };
    }
    historical(request) {
        const imported=this.db.prepare('SELECT semantic,result FROM draft_transitions WHERE campaign=? AND operation_key=?').get(this.campaign,request.transitionId);
        if(imported) { if(imported.semantic!==canonical(request)) fail('idempotency-key-reused'); return JSON.parse(imported.result); }
        const legacy=this.db.prepare("SELECT semantic,semantic_digest,result FROM command_outcomes WHERE campaign=? AND domain='draft-messages' AND logical_key=? AND semantic_format='legacy-draft-transition-v1'").get(this.campaign,'legacy-lifecycle:'+request.transitionId);
        if(legacy) { if(hash(legacy.semantic)!==legacy.semantic_digest) fail('outcome-integrity-conflict'); if(legacy.semantic!==canonical(request)) fail('idempotency-key-reused'); return JSON.parse(legacy.result); }
        const key='lifecycle:'+request.transitionId,row=this.db.prepare("SELECT semantic,semantic_digest,result FROM command_outcomes WHERE campaign=? AND domain='draft-messages' AND mode='caller-key' AND logical_key=?").get(this.campaign,key);
        const fence=!row?this.db.prepare("SELECT semantic FROM command_fences WHERE campaign=? AND domain='draft-messages' AND mode='caller-key' AND logical_key=?").get(this.campaign,key):null;
        if(!row && !fence) return null;
        if(row && hash(row.semantic)!==row.semantic_digest) fail('outcome-integrity-conflict');
        if(canonical(JSON.parse((row ?? fence).semantic).command.payload.hostRequest)!==canonical(request)) fail('idempotency-key-reused');
        if(fence) fail('historical-command-displaced');
        const value=JSON.parse(row.result); return { ...(value.hostResult ?? {}),...(value.narratorBinding?{ narratorBinding:value.narratorBinding }:{}) };
    }
    async transition(request,{ saved,storage,remainders,makeLegacyStep,assertResidualCurrent=()=>{} }) {
        const fields=['action','transitionId','expectedVersion','kind','profileId','sourceMessageId','assistantMessageId','archivedUserText','generationPosition','setId','attemptId','status','text','metadata','select','revisionId','displayedText','parentRevisionId','narratorExpected'];
        if(!request || typeof request!=='object' || Object.keys(request).some(key=>!fields.includes(key)) || typeof request.transitionId!=='string' || !/^[a-f0-9-]{36}$/.test(request.transitionId)) fail('invalid-lifecycle-request');
        assertSafeCanonicalInput(request);
        if(request.metadata && Object.keys(request.metadata).some(key=>!['sceneStakes','tagPresent'].includes(key))) fail('unsupported-lifecycle-metadata');
        const historical=this.historical(request); if(historical) return { ...this.inspect(),...historical,status:'duplicate' };
        this.guardWrite();
        const view=this.inspect(),binding=this.allocator.binding(),authority=new AuthorityRepository(this.db,this.campaign).view('draft-messages');
        if(!['sqlite','retired'].includes(authority.stage) || !authority.writable) fail('core-readiness-closed');
        if(!storage || ['campaignId','incarnation','generation','nonce'].some(key=>storage[key]!==binding[key])) fail('stale-storage-currentness');
        if(request.expectedVersion!==undefined && request.expectedVersion!==view.version) fail('draft-version-conflict');
        if(request.action!=='begin' && request.expectedVersion===undefined) fail('draft-version-required');
        if(view.pendingAcceptance || view.unacknowledged.length) fail('acceptance-recovery-required');
        if(request.action==='begin' && this.db.prepare("SELECT 1 FROM draft_sets WHERE campaign=? AND source_message=? AND state IN('accepted','acknowledged') LIMIT 1").get(this.campaign,request.sourceMessageId)) fail('accepted-turn-cannot-become-a-draft');
        const narrator=new NarratorRepository(this.db,this.campaign),narratorExpected=!view.document.activeSetId?narrator.prepareBinding():null;
        if(request.narratorExpected!==undefined && (!narratorExpected || request.narratorExpected===null || typeof request.narratorExpected!=='object' || Object.keys(request.narratorExpected).length!==2 || Object.keys(request.narratorExpected).some(key=>!['contentVersion','scopeVersion'].includes(key)) || request.narratorExpected.contentVersion!==narratorExpected.contentVersion || request.narratorExpected.scopeVersion!==narratorExpected.scopeVersion)) fail('narrator-version-conflict');
        if(view.document.activeSetId && request.action==='begin' && !narrator.binding(view.document.activeSetId,true).usable) fail('narrator-binding-generation-review-required');
        const preparedHash=request.text===undefined?null:storyHash(request.text);
        return liveTransaction(this.db,()=>{
        if(this.inspect().version!==view.version) fail('draft-version-conflict');
        const reference=kind=>this.allocator.allocate(kind,this.campaign);
        const { set,result }=advancePreparedDraftLifecycle({ view,request,readState:()=>saved,reference,scope:{ campaignId:this.campaign },version:()=>randomUUID(),hash:()=>preparedHash,semantic:canonical,rules });
        const fresh=!view.document.activeSetId,after=structuredClone(remainders),messageBindings=[];
        if(fresh) for(const [legacyId,role] of [[set.sourceMessageId,'user'],[set.assistantMessageId,'assistant']]) {
            const ordinal=after.state.messages.findIndex(message=>(message.id ?? message.compatibilityRef)===legacyId),source=after.state.messages[ordinal];
            const prior=this.db.prepare('SELECT m.id,m.role,d.state FROM working_message_links m JOIN draft_sets d ON d.campaign=m.campaign AND d.id=m.draft_id WHERE m.campaign=? AND m.legacy_id=?').get(this.campaign,legacyId);
            if(!source) fail('draft-message-source-currentness-conflict');
            if(prior) { if(prior.role!==role || !['closed','discarded'].includes(prior.state) || source.compatibilityRef!==legacyId) fail('draft-message-source-currentness-conflict'); }
            else if(source.id!==legacyId || source.role!==role) fail('draft-message-source-currentness-conflict');
            messageBindings.push({ id:prior?.id ?? reference('message'),legacyId,ordinal,role,replaceDiscarded:Boolean(prior),...(role==='assistant'?{ attemptId:set.attempts.at(-1).id }:{}) });
            if(!prior) after.state.messages[ordinal]={ compatibilityRef:legacyId,...strip(source,MESSAGE_CORE_FIELDS) };
        }
        const before=fresh?null:this.drafts.load(set.id),kind=fresh?'draft.begin':request.action==='begin'?'draft.begin-attempt':request.action==='restore'?'draft.interrupt':`draft.${request.action}`;
        const visible=request.action==='finish' && request.text===undefined?saved.messages.find(message=>message.id===set.assistantMessageId)?.content:undefined;
        const legacySteps=fresh?[makeLegacyStep(after)]:[];
        const command={ campaignId:this.campaign,commandId:reference('command'),domainId:'draft-messages',kind,provenance:{ origin:'current-user-action',writerId:'host.lifecycle' },expectedOwner:authority.owner,expectedFormatEpoch:authority.formatEpoch,expectedVersion:before?{ mode:'exact',version:before.version }:{ mode:'create-if-absent' },idempotency:{ mode:'caller-key',key:'lifecycle:'+request.transitionId },payload:{ set,...(narratorExpected?{ narratorExpected }:{}),hostRequest:request,hostResult:result,...(before?{ expectedLifecycleVersion:before.version }:{}),messageBindings,legacySteps,...(visible!==undefined?{ visibleAttempt:{ id:request.attemptId,text:visible } }:{}) } };
        const trusted=new WeakSet([command]),service=createMutationService({ db:this.db,authorize:actual=>trusted.has(actual),guardWrite:()=>{ this.guardWrite(); assertResidualCurrent(); } });
        service.apply(command,storage);
        return { ...this.inspect(),...result };
        });
    }
}

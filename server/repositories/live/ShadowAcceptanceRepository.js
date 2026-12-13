import { applyLegacyFields,prepareLegacyFields } from '../../lib/legacyFieldPatch.js';
import { CampaignRepository } from './CampaignRepository.js';
import { CoreSplitRepository,MESSAGE_CORE_FIELDS } from './CoreSplitRepository.js';
import { ShadowIdentityBindingRepository } from './ShadowIdentityBindingRepository.js';
import { DraftRepository } from './DraftRepository.js';
import { CanonicalRepository } from './CanonicalRepository.js';
import { IdentityRepository } from './IdentityRepository.js';
import { PresenceRepository } from './PresenceRepository.js';
import { HealthRepository } from './HealthRepository.js';
import { InventoryRepository } from './InventoryRepository.js';
import { AcceptanceRepository } from './AcceptanceRepository.js';
import { prepareAcceptanceFields } from './AcceptanceFieldRepository.js';
import { createCoreChangeWriter,resolvePreparedCoreOperations } from './CoreChangeRepository.js';
import { assertLegacyRemainder } from '../../services/canonicalAuthority/remainderFields.js';
import { canonical,fail } from './value.js';
import { retainedLegacyLifecycleBinding } from './AdoptedLegacyJournalRepository.js';

/** Project the closed result of the shared P3 coordinator. This never prepares
 * acceptance, runs effects, generates prose or selects gameplay authority. */
export class ShadowAcceptanceRepository {
    constructor(db,campaign,{ remainders,makeLegacyStep,remainderSnapshot,boundary=()=>{} }={}) { Object.assign(this,{ db,campaign,remainders,makeLegacyStep,remainderSnapshot,boundary }); }
    project(row,record,{ defer,sourceVersion }) {
        const { db,campaign }=this;
        if(!db.inTransaction) fail('shadow-acceptance-requires-transaction');
        if(this.remainderSnapshot) Object.assign(this,this.remainderSnapshot());
        if(!this.remainders || typeof this.makeLegacyStep!=='function') return defer(row,'shadow-remainder-snapshot-required');
        if(db.prepare("SELECT 1 FROM legacy_effect_batches WHERE campaign=? AND status<>'completed' LIMIT 1").get(campaign)) return defer(row,'shadow-remainder-recovery-required');
        const witness=row.source_witness?JSON.parse(row.source_witness):null,anchor=retainedLegacyLifecycleBinding(db,campaign) ?? JSON.parse(db.prepare("SELECT evidence FROM adoption_decisions WHERE campaign=? AND id='legacy-lifecycle-binding'").get(campaign)?.evidence ?? 'null');
        if(!witness || !anchor?.campaignInstance || witness.campaignInstance!==anchor.campaignInstance || witness.storageToken!==anchor.storageToken) return defer(row,'typed-lifecycle-identity-refresh-required');
        const { set,messages }=witness,candidate=record.frozen.candidate,revision=set.revisions.find(value=>value.id===candidate.revisionId),plans=record.frozen.plans;
        if(!Array.isArray(plans) || plans.length!==record.steps.length || plans.some((plan,index)=>plan.id!==record.steps[index].id || plan.kind!==record.steps[index].kind || plan.target!==record.steps[index].target || plan.afterBase64!==record.steps[index].afterBase64)) fail('closed-shadow-effect-plan-conflict');
        if((messages[0].value.displayContent ?? messages[0].value.content)!==candidate.archivedUserText || messages[1].value.content!==revision.text) return defer(row,'maintained-new-message-requires-typed-reimport');
        for(const plan of plans.filter(value=>['replace','archive-append'].includes(value.kind))) if(sourceVersion(plan.target)!==record.steps.find(step=>step.id===plan.id).beforeVersion) return defer(row,'unrecorded-source-save-requires-typed-reimport');
        for(const [family,value] of Object.entries(this.remainders)) assertLegacyRemainder(family,value);
        const previous=new CoreSplitRepository(db,campaign).join(this.remainders),tail=previous.state.messages.length;
        if(messages[0].ordinal!==tail || messages[1].ordinal!==tail+1 || previous.state.messages.some(value=>messages.some(row=>row.value.id===value.id))) return defer(row,'new-message-order-requires-typed-reimport');
        // Recover the recorded before-state of the two new owned messages. Their
        // content is sealed in the lifecycle witness; all changed fields retain
        // the original P3 before/after facts, including removed pending markers.
        let pair=Buffer.from(JSON.stringify({ messages:messages.map(value=>value.value) }));
        for(const step of [...record.steps].reverse()) if(step.target==='state' && step.kind==='json-fields') {
            const patches=step.patches.filter(patch=>patch.path[0]==='messages' && messages.some(row=>patch.path[1]?.id===row.value.id));
            if(patches.length) pair=applyLegacyFields(pair,[...patches].reverse().map(patch=>({ path:patch.path,before:patch.after,after:patch.before })));
        }
        previous.state.messages.push(...JSON.parse(pair).messages);
        for(const plan of plans.filter(value=>value.target==='state' && value.kind==='json-fields')) {
            const prepared=prepareLegacyFields(Buffer.from(JSON.stringify(previous.state)),plan.changes),step=record.steps.find(value=>value.id===plan.id);
            if(canonical(prepared.patches)!==canonical(step.patches)) return defer(row,'source-field-before-values-require-typed-reimport');
        }
        const additionalMessageLinks=messages.map(row=>({ legacy_id:row.value.id,ordinal:row.ordinal }));
        const prepared=prepareAcceptanceFields({ db,campaign,plans,previous,remainders:this.remainders,targetRegistry:record.frozen.targetRegistry,candidate,additionalMessageLinks });
        const step=this.makeLegacyStep(prepared.remainders),effects=new AcceptanceRepository(db,campaign);
        effects.closedEffects({ inputs:canonical({ legacySteps:[step] }) });
        const allocator=new CampaignRepository(db),bindings=new ShadowIdentityBindingRepository(db,campaign,row.operation_key),mapped=bindings.draft(set),drafts=new DraftRepository(db,campaign),story=new CanonicalRepository(db,campaign,allocator);
        drafts.insert(mapped); this.boundary('lifecycle');
        for(const transition of witness.transitions) {
            const old=db.prepare('SELECT semantic,result FROM draft_transitions WHERE campaign=? AND operation_key=?').get(campaign,transition.id);
            if(old) { if(old.semantic!==transition.request || old.result!==canonical(transition.result)) fail('shadow-draft-transition-conflict'); }
            else db.prepare('INSERT INTO draft_transitions VALUES (?,?,?,?)').run(campaign,transition.id,transition.request,canonical(transition.result));
        }
        const sequence=allocator.nextCommit(campaign,'import'),created=story.append({ turnId:mapped.turnReference,userText:candidate.archivedUserText,text:revision.text,hash:revision.hash,draftRevision:mapped.selectedRevisionId,sequence });
        const scene=String(record.sceneNumber).padStart(3,'0');
        db.prepare('INSERT INTO turn_scene_aliases VALUES (?,?,?,?)').run(campaign,created.turnId,record.sceneNumber,scene);
        db.prepare('UPDATE campaign_storage SET scene_high_water=max(scene_high_water,?),lifecycle_version=lifecycle_version+1,state_version=state_version+1 WHERE campaign=?').run(record.sceneNumber,campaign);
        db.prepare('INSERT INTO turn_revision_lineage VALUES (?,?,?,?,?,?)').run(campaign,created.revisionId,null,row.operation_key,'acceptance','shadow:'+row.operation_key+'/selected-revision');
        for(const message of messages) {
            const id=bindings.bind('message',message.value.id,'state:messages/'+message.ordinal);
            db.prepare('INSERT INTO accepted_message_links VALUES (?,?,?,?,?,?,?,?)').run(campaign,id,message.value.id,message.ordinal,message.value.role,created.turnId,created.revisionId,Object.hasOwn(message.value,'displayContent')?created.revisionId:null);
            new CoreSplitRepository(db,campaign).layout('state','messages/'+message.ordinal,message.value,MESSAGE_CORE_FIELDS,{ type:'accepted-message',message:id,scene,set:mapped.id });
        }
        this.boundary('narrative');
        const write=createCoreChangeWriter({ db,campaign,narrative:story,identity:new IdentityRepository(db,campaign,allocator),presence:new PresenceRepository(db,campaign),health:new HealthRepository(db,campaign),inventory:new InventoryRepository(db,campaign,allocator),drafts }),changes=[];
        const projectionCommand=allocator.allocate('command',campaign);
        const resolved=resolvePreparedCoreOperations(prepared.changes,{ allocator,campaign });
        for(const operation of resolved) changes.push(write(operation,{ sequence,commandId:projectionCommand,guard:()=>db.prepare("SELECT count(*) n FROM domain_authority WHERE campaign=? AND stage='shadow' AND first_write=0").get(campaign).n===6 && db.prepare('SELECT gate FROM campaign_storage WHERE campaign=?').get(campaign)?.gate==='candidate' }));
        for(const operation of resolved.filter(row=>row.kind==='entity.create' && row.entityKind==='container')) db.prepare('INSERT INTO shadow_collection_holders VALUES (?,?,?,?,?,?)').run(campaign,operation.entity,row.operation_key,witness.stateSource.path,witness.stateSource.version,'$/context/inventoryItems:collection-holder');
        new CoreSplitRepository(db,campaign).refreshShadowLayouts(prepared.sourceView);
        this.boundary('core');
        const command=record.frozen.command,receipt={ logicalKey:row.operation_key,semanticRequest:record.semanticRequest,semanticDigest:record.semanticDigest,acknowledged:record.acknowledged,bundleDigest:record.frozen.bundleDigest ?? null,targetRegistry:record.frozen.targetRegistry,targets:record.steps.map(({ target,afterVersion })=>({ target,afterVersion })) };
        const existingOutcome=db.prepare('SELECT * FROM command_outcomes WHERE campaign=? AND domain=? AND mode=? AND logical_key=?').get(campaign,'narrative-evidence',command.idempotency.mode,row.operation_key);
        if(existingOutcome) {
            if(existingOutcome.command_id!==command.commandId || existingOutcome.semantic_format!=='legacy-story-accept-v1' || existingOutcome.semantic!==record.semanticRequest || existingOutcome.semantic_digest!==record.semanticDigest || existingOutcome.result!==canonical(record.outcome) || existingOutcome.content_version!==record.outcome.head || existingOutcome.applied_owner!=='legacy-runtime' || existingOutcome.applied_epoch!==command.expectedFormatEpoch) fail('shadow-existing-legacy-outcome-conflict');
        } else db.prepare('INSERT INTO command_outcomes VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)').run(campaign,'narrative-evidence',command.idempotency.mode,row.operation_key,command.commandId,'legacy-story-accept-v1',record.semanticRequest,record.semanticDigest,canonical(record.outcome),record.outcome.head,'legacy-runtime',command.expectedFormatEpoch,'historical');
        const existingAlias=db.prepare('SELECT domain,mode,logical_key FROM command_aliases WHERE campaign=? AND alias=?').get(campaign,row.operation_key);
        if(existingAlias) {
            if(existingAlias.domain!=='narrative-evidence' || existingAlias.mode!==command.idempotency.mode || existingAlias.logical_key!==row.operation_key) fail('shadow-existing-legacy-alias-conflict');
        } else db.prepare('INSERT INTO command_aliases VALUES (?,?,?,?,?)').run(campaign,row.operation_key,'narrative-evidence',command.idempotency.mode,row.operation_key);
        db.prepare('INSERT INTO legacy_history_receipts VALUES (?,?,?,?,?,?,?,?)').run(campaign,row.operation_key,'acceptance',row.before_head,row.after_head,sequence,'shadow:'+row.operation_key,canonical(receipt));
        effects.commitEffects({ commandId:'shadow:'+row.operation_key },{ inputs:canonical({ legacySteps:[step] }) });
        this.boundary('receipt');
        const provenance=allocator.allocate('evidence',campaign),changeSet=allocator.allocate('change-set',campaign),head=story.head().token;
        db.prepare('INSERT INTO provenance VALUES (?,?,?,?,?,?)').run(campaign,provenance,sequence,'migration','host.shadow-acceptance',canonical({ operationKey:row.operation_key,sourceVersion:row.source_version,closedDigest:row.closed_digest,witnessDigest:row.witness_digest }));
        db.prepare('INSERT INTO change_sets VALUES (?,?,?,?,?)').run(campaign,changeSet,sequence,projectionCommand,provenance);
        const finalRecords=new Map([{ domain:'narrative-evidence',id:created.turnId,token:created.revisionId },...changes].map(change=>[canonical([change.domain,change.id,change.key ?? change.id]),change]));
        for(const change of finalRecords.values()) db.prepare('INSERT INTO change_set_records VALUES (?,?,?,?,?,?)').run(campaign,changeSet,change.domain,change.id,change.token ?? `row-v1:${change.key ?? change.id}:${change.version}`,change.key ?? change.id);
        db.prepare("INSERT INTO dirty_artifacts(campaign,kind,artifact_key,source_commit,source_version) VALUES (?,'compatibility-export','campaign',?,?) ON CONFLICT(campaign,kind,artifact_key) DO UPDATE SET source_commit=excluded.source_commit,source_version=excluded.source_version").run(campaign,sequence,head);
        db.prepare("UPDATE shadow_operations SET status='projected',projected_commit=? WHERE campaign=? AND operation_key=?").run(sequence,campaign,row.operation_key);
        this.boundary('before-commit');
        return { status:'projected',operationKey:row.operation_key,head,changeSet,remainderReconciliationRequired:true };
    }
}

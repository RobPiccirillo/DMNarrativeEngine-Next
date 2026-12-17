import { isMutationCommand } from '@narrative/engine/contracts/mutation';
import { validateAuthorityExpectation,matchesVersion } from '@narrative/engine/contracts/authorityRouter';
import { liveTransaction,runLiveCommand } from '../../db/liveCampaignDb.js';
import { CampaignRepository } from './CampaignRepository.js';
import { CanonicalRepository } from './CanonicalRepository.js';
import { IdentityRepository } from './IdentityRepository.js';
import { PresenceRepository } from './PresenceRepository.js';
import { HealthRepository } from './HealthRepository.js';
import { InventoryRepository } from './InventoryRepository.js';
import { OutcomeRepository,commandSemantics } from './OutcomeRepository.js';
import { AuthorityRepository } from './AuthorityRepository.js';
import { DraftRepository } from './DraftRepository.js';
import { AcceptanceRepository } from './AcceptanceRepository.js';
import { canonical,CORE_OWNERS,fail,storyHash } from './value.js';
import { createCoreChangeWriter,coreOperationDomain,resolvePreparedCoreOperations } from './CoreChangeRepository.js';
import { NarratorRepository } from './NarratorRepository.js';

const domainFor=coreOperationDomain;
const object=value=>value!==null && typeof value==='object' && !Array.isArray(value);
export function createMutationService({ db,authorize=()=>false,guardWrite=()=>{},boundary=()=>{} }) {
    const campaignRepository=new CampaignRepository(db),binding=campaignRepository.binding(),campaign=binding.campaignId;
    const narrative=new CanonicalRepository(db,campaign,campaignRepository),identity=new IdentityRepository(db,campaign,campaignRepository),presence=new PresenceRepository(db,campaign),health=new HealthRepository(db,campaign),inventory=new InventoryRepository(db,campaign,campaignRepository),outcomes=new OutcomeRepository(db,campaign),authority=new AuthorityRepository(db,campaign),drafts=new DraftRepository(db,campaign);
    const writeCoreChange=createCoreChangeWriter({ db,campaign,narrative,identity,presence,health,inventory,drafts });
    const rowToken=(key,row)=>row?`row-v1:${key}:${row.version}`:null;
    function currentVersion(command,head) {
        const operation=command.payload;
        if (command.kind==='story.accept') return head.token;
        if(command.kind==='state.save') { const state=db.prepare('SELECT lifecycle_version,state_version FROM campaign_storage WHERE campaign=?').get(campaign); return `state-v1:${head.version}:${state.lifecycle_version}:${state.state_version}`; }
        if (command.kind.startsWith('draft.')) {
            const row=db.prepare('SELECT version FROM draft_sets WHERE campaign=? AND id=?').get(campaign,operation.set?.id ?? null);
            return row?`draft-v1:${operation.set.id}:${row.version}`:null;
        }
        if (command.kind==='entity.create' || command.kind==='item.create') return null;
        if (['entity.update-identity','entity.retire'].includes(command.kind)) return rowToken(operation.entity,db.prepare('SELECT version FROM entities WHERE campaign=? AND id=? AND tombstone=0').get(campaign,operation.entity ?? null));
        if(command.kind==='entity.set-control') return rowToken(operation.entity+':control',db.prepare('SELECT version FROM entity_control WHERE campaign=? AND entity=?').get(campaign,operation.entity ?? null));
        if (command.kind==='presence.set') return rowToken(operation.entity,db.prepare('SELECT version FROM presence WHERE campaign=? AND entity=?').get(campaign,operation.entity ?? null));
        if (command.kind==='health.set') return rowToken(operation.entity+':'+operation.resource,db.prepare('SELECT version FROM health_resources WHERE campaign=? AND entity=? AND resource=?').get(campaign,operation.entity ?? null,operation.resource ?? null));
        if (['condition.add','condition.remove'].includes(command.kind)) return rowToken(operation.entity+':'+operation.code,db.prepare('SELECT version FROM conditions WHERE campaign=? AND entity=? AND code=? AND ended_commit IS NULL').get(campaign,operation.entity ?? null,operation.code ?? null));
        if (['item.update','item.retire','inventory.consume','inventory.equip','inventory.transfer'].includes(command.kind)) return rowToken(operation.item,db.prepare('SELECT version FROM items WHERE campaign=? AND id=?').get(campaign,operation.item ?? null));
        fail('unsupported-critical-operation');
    }
    function change(command,operation,sequence) {
        return writeCoreChange(operation,{ sequence,commandId:command.commandId,guard:()=>{
            const view=authority.view(domainFor(operation.kind));
            if (!view?.writable || view.owner!==CORE_OWNERS[domainFor(operation.kind)] || view.formatEpoch!==command.expectedFormatEpoch) fail('critical-owner-conflict');
            if (authorize(command,operation)!==true) fail('host-operation-not-authorized');
            if (command.provenance.origin==='model-derived' && (operation.kind==='presence.set' && identity.get(operation.entity).controller==='human' || operation.kind.startsWith('entity.'))) fail('player-agency-required');
            return true;
        } });
    }
    function apply(command,storage) {
        if (!object(command) || !isMutationCommand(command,command.kind,payload=>object(payload)) || command.campaignId!==campaign) fail('malformed-command');
        let preparedBinding=command.payload.narratorExpected;
        if(command.kind==='draft.begin' && !preparedBinding) {
            const historical=outcomes.find(command); if(historical) return historical;
            preparedBinding=new NarratorRepository(db,campaign).prepareBinding();
        }
        return runLiveCommand(db,command,()=>liveTransaction(db,()=>{
            boundary('begin');
            const historical=outcomes.find(command); if (historical) return historical;
            guardWrite();
            const actualBinding=campaignRepository.binding();
            if (!storage || ['incarnation','generation','nonce'].some(key=>storage[key]!==actualBinding[key])) fail('stale-storage-currentness');
            if(command.domainId==='narrator-direction') {
                if(storage.campaignId!==campaign) fail('stale-storage-currentness');
                const narrator=new NarratorRepository(db,campaign),view=narrator.view();
                const rejected=validateAuthorityExpectation(command,view); if(rejected) fail(rejected.reason ?? rejected.status);
                if(command.kind!=='narrator.command' || command.provenance.origin!=='current-user-action' || command.provenance.writerId!=='host.narrator-editor' || authorize(command)!==true) fail('host-command-not-authorized');
                if(command.expectedVersion.mode!=='exact' || !matchesVersion(command.expectedVersion,narrator.version())) fail('version-conflict');
                if(db.prepare("SELECT 1 FROM legacy_effect_batches WHERE campaign=? AND status<>'completed' LIMIT 1").get(campaign)) fail('required-legacy-effects-unresolved');
                if(db.prepare("SELECT 1 FROM acceptance_preparations WHERE campaign=? AND disposition='current' AND status<>'acknowledged' LIMIT 1").get(campaign)) fail('acceptance-write-owned');
                const provenance=campaignRepository.allocate('evidence',campaign),changeSet=campaignRepository.allocate('change-set',campaign);
                db.prepare('INSERT INTO provenance VALUES (?,?,?,?,?,?)').run(campaign,provenance,null,command.provenance.origin,command.provenance.writerId,canonical(command.provenance));
                const changed=narrator.change(command,provenance); boundary('narrator-data');
                const version=narrator.version(),head=narrative.head().token,value={ ...changed,head,changeSet };
                db.prepare('INSERT INTO change_sets VALUES (?,?,?,?,?)').run(campaign,changeSet,null,command.commandId,provenance);
                db.prepare('INSERT INTO change_set_records VALUES (?,?,?,?,?,?)').run(campaign,changeSet,'narrator-direction',changed.id ?? campaign,version,changed.id ?? campaign);
                db.prepare("INSERT INTO dirty_artifacts(campaign,kind,artifact_key,source_version) VALUES (?,'narrator-view','campaign',?) ON CONFLICT(campaign,kind,artifact_key) DO UPDATE SET source_version=excluded.source_version").run(campaign,version);
                outcomes.record(command,value,version); boundary('outcome');
                narrator.latch(command); boundary('latch'); boundary('before-commit');
                return { status:'accepted',value,version };
            }
            const rejected=validateAuthorityExpectation(command,authority.view(command.domainId)); if (rejected) fail(rejected.reason ?? rejected.status);
            if (domainFor(command.kind)!==command.domainId || !CORE_OWNERS[command.domainId]) fail('unsupported-domain-command');
            if (authorize(command)!==true) fail('host-command-not-authorized');
            if (db.prepare("SELECT 1 FROM legacy_effect_batches WHERE campaign=? AND status<>'completed' LIMIT 1").get(campaign)) fail('required-legacy-effects-unresolved');
            if(command.kind!=='story.accept' && db.prepare("SELECT 1 FROM acceptance_preparations WHERE campaign=? AND disposition='current' AND status='prepared' LIMIT 1").get(campaign)) fail('acceptance-write-owned');
            const head=narrative.head();
            const actualVersion=currentVersion(command,head);
            if (command.expectedVersion.mode!==(actualVersion===null?'create-if-absent':'exact') || !matchesVersion(command.expectedVersion,actualVersion)) fail('version-conflict');
            boundary('validated');
            let sequence=null,value,records=[],coreMutation=true,narratorBound=false;
            if (['draft.begin','draft.begin-attempt','draft.finish','draft.select','draft.edit','draft.interrupt','draft.discard'].includes(command.kind)) {
                if (command.kind==='draft.begin' && command.payload.set?.expectedHead!==head.token) fail('draft-head-conflict');
                if (command.kind==='draft.begin' && (command.payload.set.state!=='streaming' || command.payload.set.revisions.length!==0 || command.payload.set.attempts.length!==1 || command.payload.set.attempts[0].status!=='streaming' || command.payload.set.attempts[0].kind!=='initial')) fail('invalid-draft-begin');
                const loaded=command.kind==='draft.begin'?drafts.insert(command.payload.set):drafts.update(command.payload.set,command.payload.expectedLifecycleVersion);
                let narratorBinding=null;
                if(command.kind==='draft.begin') {
                    const narrator=new NarratorRepository(db,campaign);
                    narratorBinding=narrator.bind(command,preparedBinding,boundary);
                    narratorBound=true;
                }
                db.prepare('UPDATE campaign_storage SET lifecycle_version=lifecycle_version+1 WHERE campaign=?').run(campaign);
                for(const message of command.payload.messageBindings ?? []) {
                    if(message.replaceDiscarded) {
                        const prior=db.prepare('SELECT m.role,d.state FROM working_message_links m JOIN draft_sets d ON d.campaign=m.campaign AND d.id=m.draft_id WHERE m.campaign=? AND m.id=? AND m.legacy_id=?').get(campaign,message.id,message.legacyId);
                        if(!prior || prior.role!==message.role || !['closed','discarded'].includes(prior.state)) fail('draft-message-claim-conflict');
                        db.prepare('DELETE FROM working_message_links WHERE campaign=? AND id=?').run(campaign,message.id);
                    }
                    db.prepare('INSERT INTO working_message_links VALUES (?,?,?,?,?,?,?,?,?)').run(campaign,message.id,message.legacyId,message.ordinal,message.role,loaded.set.id,null,message.attemptId ?? null,null);
                }
                if(command.payload.visibleAttempt && db.prepare('UPDATE draft_attempts SET visible_abort_text=? WHERE campaign=? AND id=? AND draft=?').run(command.payload.visibleAttempt.text,campaign,command.payload.visibleAttempt.id,loaded.set.id).changes!==1) fail('missing-visible-attempt');
                db.prepare("UPDATE working_message_links SET revision_id=?,display_revision_id=?,attempt_id=? WHERE campaign=? AND draft_id=? AND role='assistant'").run(loaded.set.selectedRevisionId ?? null,loaded.set.displayedRevisionId ?? null,loaded.set.attempts.at(-1)?.id ?? null,campaign,loaded.set.id);
                if(command.payload.legacySteps?.length) new AcceptanceRepository(db,campaign).commitEffects(command,{ inputs:canonical({ legacySteps:command.payload.legacySteps }) });
                value={ setId:loaded.set.id,lifecycleVersion:loaded.version,...(command.payload.hostResult?{ hostResult:command.payload.hostResult }:{}) ,...(narratorBinding?{ narratorBinding }:{}) }; records=[{ domain:'draft-messages',id:command.payload.set.id,token:loaded.version }];
            } else if(command.kind==='state.save') {
                if(!Array.isArray(command.payload.operations) || !Array.isArray(command.payload.legacySteps)) fail('closed-state-save-required');
                coreMutation=command.payload.operations.length>0;
                if(coreMutation) sequence=campaignRepository.nextCommit(campaign,'tracked-change',command.commandId);
                for(const operation of resolvePreparedCoreOperations(command.payload.operations,{ allocator:campaignRepository,campaign })) records.push(change(command,operation,sequence));
                new AcceptanceRepository(db,campaign).commitEffects(command,{ inputs:canonical({ legacySteps:command.payload.legacySteps }) });
                db.prepare('UPDATE campaign_storage SET state_version=state_version+1 WHERE campaign=?').run(campaign);
                value={ saved:true,...(command.payload.hostResult?{ hostResult:command.payload.hostResult }:{}) };
            } else {
                sequence=campaignRepository.nextCommit(campaign,command.kind==='story.accept'?'acceptance':'tracked-change',command.commandId);
                boundary('head');
                if (command.kind==='story.accept') {
                    const preparation=db.prepare('SELECT * FROM acceptance_preparations WHERE campaign=? AND operation_key=?').get(campaign,command.payload.preparationKey);
                    if (!preparation || preparation.command_id!==command.commandId || preparation.status!=='prepared' || preparation.candidate!==canonical(command.payload.candidate) || preparation.semantic!==commandSemantics(command)) fail('missing-exact-acceptance-preparation');
                    const candidate=command.payload.candidate,loaded=drafts.load(candidate.setId),set=loaded.set,revision=set.revisions.find(revision=>revision.id===candidate.revisionId);
                    if (set.state!=='ready' || set.selectedRevisionId!==candidate.revisionId || set.displayedRevisionId!==candidate.revisionId || set.selectionVersion!==candidate.expectedSelectionVersion || !revision || revision.hash!==candidate.hash || revision.hash!==storyHash(revision.text) || set.archivedUserText!==candidate.archivedUserText || set.expectedHead!==head.token || (revision.generationPosition ?? null)!==(candidate.generationPosition ?? null)) fail('stale-selection');
                    value=narrative.append({ turnId:set.turnReference,userText:set.archivedUserText,text:revision.text,hash:revision.hash,draftRevision:revision.id,sequence });
                    const sceneNumber=command.payload.expectedSceneNumber ?? db.prepare('UPDATE campaign_storage SET scene_high_water=scene_high_water+1 WHERE campaign=? RETURNING scene_high_water').get(campaign).scene_high_water;
                    if(!Number.isSafeInteger(sceneNumber) || sceneNumber<1 || sceneNumber>db.prepare('SELECT scene_high_water FROM campaign_storage WHERE campaign=?').get(campaign).scene_high_water) fail('invalid-acceptance-scene-reservation');
                    value.sceneId=String(sceneNumber).padStart(3,'0');
                    db.prepare('INSERT INTO turn_scene_aliases VALUES (?,?,?,?)').run(campaign,value.turnId,sceneNumber,value.sceneId);
                    value={ ...value,narrativeRevisionId:value.revisionId,revisionId:candidate.revisionId,sceneNumber,deterministicEffectsComplete:true,...(command.payload.worldmapProjection?{ worldmapProjection:command.payload.worldmapProjection }:{}) };
                    for(const message of db.prepare('SELECT * FROM working_message_links WHERE campaign=? AND draft_id=?').all(campaign,set.id)) {
                        db.prepare('DELETE FROM working_message_links WHERE campaign=? AND id=?').run(campaign,message.id);
                        db.prepare('INSERT INTO accepted_message_links VALUES (?,?,?,?,?,?,?,?)').run(campaign,message.id,message.legacy_id,message.ordinal,message.role,value.turnId,value.narrativeRevisionId,null);
                    }
                    db.prepare("UPDATE draft_sets SET state='accepted',active=0,version=version+1 WHERE campaign=? AND id=?").run(campaign,set.id);
                    if(command.payload.acceptedSelectionVersion) db.prepare('UPDATE draft_selection SET selection_version=? WHERE campaign=? AND draft=?').run(command.payload.acceptedSelectionVersion,campaign,set.id);
                    db.prepare("UPDATE acceptance_preparations SET status='committed' WHERE campaign=? AND operation_key=?").run(campaign,command.payload.preparationKey);
                    records.push({ domain:'narrative-evidence',id:value.turnId },{ domain:'draft-messages',id:set.id });
                    new AcceptanceRepository(db,campaign).commitEffects(command,preparation);
                    boundary('legacy-obligation');
                    boundary('narrative');
                    if (!Array.isArray(command.payload.changes)) fail('closed-critical-changes-required');
                    for (const operation of resolvePreparedCoreOperations(command.payload.changes,{ allocator:campaignRepository,campaign })) { records.push(change(command,operation,sequence)); boundary('critical-row'); }
                } else { if (command.payload.kind!==command.kind) fail('kind-payload-mismatch'); const changed=change(command,command.payload,sequence); records.push(changed); value={ id:changed.id }; boundary('critical-row'); }
            }
            const headAfter=narrative.head().token,version=command.kind==='state.save'?currentVersion(command,narrative.head()):command.kind==='story.accept'?headAfter:records[0].token ?? `row-v1:${records[0].key ?? records[0].id}:${records[0].version}`,provenance=campaignRepository.allocate('evidence',campaign),changeSet=campaignRepository.allocate('change-set',campaign);
            db.prepare('INSERT INTO provenance VALUES (?,?,?,?,?,?)').run(campaign,provenance,sequence,command.provenance.origin,command.provenance.writerId ?? null,canonical(command.provenance));
            db.prepare('INSERT INTO change_sets VALUES (?,?,?,?,?)').run(campaign,changeSet,sequence,command.commandId,provenance);
            const finalRecords=new Map(records.map(record=>[JSON.stringify([record.domain,record.id,record.key ?? record.id]),record]));
            for (const record of finalRecords.values()) db.prepare('INSERT INTO change_set_records VALUES (?,?,?,?,?,?)').run(campaign,changeSet,record.domain,record.id,record.token ?? (record.version?`row-v1:${record.key ?? record.id}:${record.version}`:version),record.key ?? record.id);
            boundary('provenance-changes');
            db.prepare('INSERT INTO dirty_artifacts(campaign,kind,artifact_key,source_commit,source_version) VALUES (?,?,?,?,?) ON CONFLICT(campaign,kind,artifact_key) DO UPDATE SET source_commit=excluded.source_commit,source_version=excluded.source_version').run(campaign,'compatibility-export','campaign',sequence,version);
            boundary('dirty');
            value={ ...value,head:headAfter,changeSet };
            outcomes.record(command,value,version); boundary('outcome');
            if(narratorBound) { new NarratorRepository(db,campaign).latch(command); boundary('narrator-latch'); }
            if(coreMutation) {
                authority.latch(command.commandId,sequence); boundary('latch');
                if(authority.rows()[0].stage==='sqlite') authority.transition('retire',{ sourceDigest:actualBinding.adoptionDigest });
            }
            boundary('before-commit');
            return { status:'accepted',value,version };
        }));
    }
    return Object.freeze({ apply,readNarrative:options=>{ if (!['sqlite','retired'].includes(authority.view('narrative-evidence')?.stage)) fail('candidate-authority-unavailable'); return narrative.page(options); },inspectAuthority:domain=>authority.view(domain),binding:()=>({ ...campaignRepository.binding() }) });
}

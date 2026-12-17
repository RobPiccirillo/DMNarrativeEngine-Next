import { canonical,hash,digest } from './value.js';
import { parseStableId,getStableIdCampaign } from '@narrative/engine/contracts/identity';
import { assertLegacyRemainder } from '../../services/canonicalAuthority/remainderFields.js';
import { auditNarratorHistory } from './NarratorHistoryAudit.js';

/** Independently explain retained non-Story outcomes. None of these receipts
 * authorizes a new core change or contributes fictional values to comparison. */
export function auditShadowOperationalHistory({ db,campaign,add }) {
    const outcomes=db.prepare("SELECT * FROM command_outcomes WHERE campaign=? AND semantic_format<>'legacy-story-accept-v1'").all(campaign);
    const provenance=new Set(),changeSets=new Set(),nativeCommands=new Set(),nativeVersions=new Set(); let nativeStateWrites=0;
    for(const row of outcomes) {
        try {
            if(hash(row.semantic)!==row.semantic_digest) throw new Error('semantic-digest');
            const semantic=JSON.parse(row.semantic),result=JSON.parse(row.result);
            if(canonical(semantic)!==row.semantic || canonical(result)!==row.result) throw new Error('noncanonical-receipt');
            if(row.domain==='narrator-direction') {
                auditNarratorHistory({ db,campaign,row,semantic,result,provenance,changeSets });
                continue;
            }
            if(row.semantic_format==='mutation-command-v1') {
                const command=semantic.command,request=command?.payload?.hostRequest,writer=command?.provenance?.writerId;
                if(semantic.schema!=='mutation-command-v1' || command?.campaignId!==campaign || command.domainId!=='identity-control' || command.kind!=='state.save' || command.provenance?.origin!=='deterministic-engine' || !['host.checked-state-save','host.checked-collection-save'].includes(writer) || command.idempotency?.mode!=='caller-key' || command.idempotency.key!==row.logical_key || row.domain!=='identity-control' || row.mode!=='caller-key' || row.applied_owner!=='sqlite.identity' || !parseStableId(row.command_id,'command') || getStableIdCampaign(row.command_id)!==campaign || !Number.isSafeInteger(row.applied_epoch) || row.applied_epoch<1 || !request || !/^[a-f0-9-]{36}$/.test(request.requestId) || row.logical_key!==(writer==='host.checked-state-save'?'state-save:':'collection-save:')+request.requestId) throw new Error('native-save-binding');
                if(!Array.isArray(command.payload.operations) || command.payload.operations.length || !Array.isArray(command.payload.legacySteps) || command.payload.legacySteps.length!==1 || result.saved!==true) throw new Error('native-core-operation-in-legacy-shadow');
                const step=command.payload.legacySteps[0],after=Buffer.from(step.afterBase64 ?? '','base64');
                if(step.target!=='legacy/remainders.json' || after.toString('base64')!==step.afterBase64 || 'sha256:'+hash(after)!==step.afterVersion) throw new Error('native-remainder-bytes');
                for(const [family,value] of Object.entries(JSON.parse(after.toString('utf8')))) assertLegacyRemainder(family,value);
                const previous=command.expectedVersion?.version?.split(':'),next=row.content_version.split(':');
                if(command.expectedVersion?.mode!=='exact' || previous?.length!==4 || next.length!==4 || previous[0]!=='state-v1' || next[0]!=='state-v1' || previous.slice(1).some(value=>!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) || next.slice(1).some(value=>!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) || previous[1]!==next[1] || previous[2]!==next[2] || Number(next[3])!==Number(previous[3])+1 || nativeCommands.has(row.command_id) || nativeVersions.has(row.content_version)) throw new Error('native-state-version-movement');
                const sets=db.prepare('SELECT * FROM change_sets WHERE campaign=? AND command_id=?').all(campaign,row.command_id);
                if(sets.length!==1 || sets[0].id!==result.changeSet || sets[0].commit_sequence!==null || db.prepare('SELECT 1 FROM change_set_records WHERE campaign=? AND change_set=?').get(campaign,sets[0].id)) throw new Error('native-noncore-change-set');
                const evidence=db.prepare('SELECT * FROM provenance WHERE campaign=? AND id=?').get(campaign,sets[0].provenance);
                if(!evidence || evidence.commit_sequence!==null || evidence.origin!==command.provenance.origin || evidence.writer!==writer || evidence.semantic!==canonical(command.provenance)) throw new Error('native-noncore-provenance');
                const batch=db.prepare('SELECT status FROM legacy_effect_batches WHERE campaign=? AND command_id=?').get(campaign,row.command_id),steps=db.prepare('SELECT * FROM legacy_effect_steps WHERE campaign=? AND command_id=? ORDER BY ordinal').all(campaign,row.command_id);
                if(batch?.status!=='completed' || steps.length!==1 || steps[0].status!=='applied' || steps[0].target!==step.target || steps[0].before_version!==step.beforeVersion || steps[0].after_version!==step.afterVersion || canonical(JSON.parse(steps[0].operations))!==canonical({ afterBase64:step.afterBase64 })) throw new Error('native-noncore-reconciliation');
                provenance.add(evidence.id); changeSets.add(sets[0].id); nativeCommands.add(row.command_id); nativeVersions.add(row.content_version); nativeStateWrites++;
            } else {
                const intent=db.prepare('SELECT * FROM adopted_legacy_file_intents WHERE campaign=? AND operation_key=?').get(campaign,row.logical_key);
                const isDraft=row.semantic_format==='legacy-draft-transition-v1',isState=row.semantic_format==='legacy-state-save-v1',isCollection=row.semantic_format==='legacy-collection-save-v1';
                if(!isDraft && !isState && !isCollection || !intent || intent.status!=='completed' || intent.command_id!==row.command_id || intent.domain!==row.domain || intent.semantic_format!==row.semantic_format || intent.semantic!==row.semantic || intent.semantic_digest!==row.semantic_digest || intent.result!==row.result || intent.after_version!==row.content_version || intent.epoch!==row.applied_epoch || row.applied_owner!=='legacy-runtime' || row.mode!=='caller-key') throw new Error('legacy-file-outcome-binding');
                const bytes=Buffer.from(intent.after_bytes,'base64');
                if(bytes.toString('base64')!==intent.after_bytes || 'sha256:'+hash(bytes)!==intent.after_version) throw new Error('legacy-file-after-bytes');
                const after=JSON.parse(bytes.toString('utf8')),expectedKey=isDraft?'legacy-lifecycle:':isState?'legacy-state-save:':'legacy-collection-save:';
                const id=isDraft?semantic.transitionId:semantic.requestId;
                if(!/^[a-f0-9-]{36}$/.test(id) || row.logical_key!==expectedKey+id || row.domain!==(isDraft?'draft-messages':'identity-control') || intent.target!==(isDraft?'.drafts.json':isState?'.state.json':semantic.family==='metadata'?'.json':'.'+semantic.family+'.json')) throw new Error('legacy-file-request-binding');
                if(isCollection && canonical(after)!==canonical(semantic.value)) throw new Error('legacy-collection-value');
                const alias=db.prepare('SELECT domain,mode,logical_key FROM command_aliases WHERE campaign=? AND alias=?').get(campaign,row.logical_key);
                if(alias?.domain!==row.domain || alias.mode!==row.mode || alias.logical_key!==row.logical_key) throw new Error('legacy-file-outcome-alias');
            }
        } catch(error) { add('shadow-operational-receipt-conflict:'+error.message,row.logical_key); }
    }
    for(const row of db.prepare('SELECT operation_key,status FROM adopted_legacy_file_intents WHERE campaign=?').all(campaign)) if(row.status!=='completed' || !outcomes.some(outcome=>outcome.logical_key===row.operation_key)) add('shadow-unresolved-file-intent',row.operation_key);
    let restoreWrites=0;
    for(const row of db.prepare("SELECT p.*,t.source_digest,t.proof_digest FROM provenance p JOIN core_transitions t ON t.campaign=p.campaign AND t.verification_id=p.id AND t.action='snapshot-restore' WHERE p.campaign=?").all(campaign)) {
        try {
            const evidence=JSON.parse(row.semantic);
            if(row.origin!=='recovery-repair' || row.writer!=='host.snapshot-restore' || row.commit_sequence!==null || evidence.parentBackupDigest!==row.source_digest || evidence.proofDigest!==row.proof_digest || evidence.proofDigest!==digest({ target:evidence.targetSemanticDigest,displaced:evidence.displacedSemanticDigest })) throw new Error('restore-control-provenance');
            provenance.add(row.id); nativeStateWrites++; restoreWrites++;
        } catch(error) { add('shadow-operational-receipt-conflict:'+error.message,row.id); }
    }
    const displacedStory=db.prepare("SELECT logical_key,semantic,semantic_digest FROM command_outcomes WHERE campaign=? AND semantic_format='legacy-story-accept-v1' AND disposition='displaced'").all(campaign);
    for(const row of displacedStory) if(hash(row.semantic)!==row.semantic_digest || !db.prepare('SELECT 1 FROM legacy_replay_envelopes WHERE campaign=? AND operation_key=?').get(campaign,row.logical_key)) add('shadow-displaced-replay-evidence-missing',row.logical_key);
    return { outcomeCount:outcomes.length+displacedStory.length,nativeStateWrites,restoreWrites,provenance,changeSets };
}

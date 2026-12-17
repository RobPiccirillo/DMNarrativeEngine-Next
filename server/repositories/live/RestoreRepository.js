import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { openLiveCampaignDb,liveTransaction,liveIntegrity } from '../../db/liveCampaignDb.js';
import { recoveryState } from './BackupRepository.js';
import { CampaignRepository } from './CampaignRepository.js';
import { CORE_OWNERS,canonical,digest,fail } from './value.js';
import { preserveLegacyReplayEnvelopes } from './LegacyReplayRepository.js';
import { restoreNarratorMetadata } from './NarratorRecoveryRepository.js';

export function mergeRestoreOperationalHistory({ restored,displaced,generation,nonce=randomUUID(),parentBackupDigest,narratorImported=false,lifecycleOperation }) {
    const target=recoveryState(restored),previous=recoveryState(displaced);
    if (target.campaign!==previous.campaign || target.adoptionDigest!==previous.adoptionDigest || target.storage.incarnation!==previous.storage.incarnation) fail('restore-identity-conflict');
    const legacyTarget=target.legacyAdapter && target.control.every(row=>row.stage==='legacy');
    const eligible=state=>state.control.every(row=>['sqlite','retired'].includes(row.stage)) || state.legacyAdapter && state.control.every(row=>row.stage==='legacy' && !row.first_write);
    if (!eligible(target) || !eligible(previous)) fail('restore-requires-explicit-authority-decision');
    if(legacyTarget && previous.control.some(row=>row.first_write)) fail('restore-legacy-after-new-owner-write-prohibited');
    if (!generation || generation===target.storage.generation || generation===previous.storage.generation || !nonce || nonce===target.storage.nonce || nonce===previous.storage.nonce || !parentBackupDigest) fail('restore-currentness-must-rotate');
    // This is the private, digest-checked lifecycle record, never an HTTP policy
    // flag. Rename is admitted only for the exact current snapshot and planned
    // generation. A genuine restore (including continuation) keeps expiration.
    const storageRename=Boolean(lifecycleOperation?.newStorageKey);
    if(storageRename && (narratorImported || lifecycleOperation.format!=='whole-generation-restore-v1' || lifecycleOperation.timestamp!=='storage-rename'
        || lifecycleOperation.parentBackupDigest!==parentBackupDigest || lifecycleOperation.nextBinding?.generation!==generation || lifecycleOperation.nextBinding?.nonce!==nonce
        || lifecycleOperation.oldBinding?.campaignId!==target.campaign || lifecycleOperation.oldBinding?.generation!==previous.storage.generation
        || lifecycleOperation.oldState?.semanticDigest!==previous.semanticDigest || target.semanticDigest!==previous.semanticDigest)) fail('rename-snapshot-not-current');
    return liveTransaction(restored,()=>{
        const campaign=target.campaign;
        for (const commit of displaced.prepare('SELECT * FROM commits WHERE campaign=? ORDER BY sequence').all(campaign)) {
            const existing=restored.prepare('SELECT * FROM commits WHERE campaign=? AND sequence=?').get(campaign,commit.sequence);
            if (existing && canonical(existing)!==canonical(commit)) fail('restore-commit-identity-conflict');
            if (!existing) restored.prepare('INSERT INTO commits VALUES (?,?,?,?,?)').run(commit.campaign,commit.sequence,commit.parent,commit.kind,commit.command_id);
        }
        for(const evidence of displaced.prepare('SELECT * FROM provenance WHERE campaign=?').all(campaign)) {
            const existing=restored.prepare('SELECT * FROM provenance WHERE campaign=? AND id=?').get(campaign,evidence.id);
            if(existing && canonical(existing)!==canonical(evidence)) fail('restore-provenance-conflict');
            if(!existing) restored.prepare('INSERT INTO provenance VALUES (?,?,?,?,?,?)').run(evidence.campaign,evidence.id,evidence.commit_sequence,evidence.origin,evidence.writer,evidence.semantic);
        }
        for(const transition of displaced.prepare('SELECT * FROM core_transitions WHERE campaign=? ORDER BY generation').all(campaign)) {
            const existing=restored.prepare('SELECT * FROM core_transitions WHERE campaign=? AND generation=?').get(campaign,transition.generation);
            if(existing && canonical(existing)!==canonical(transition)) fail('restore-transition-history-conflict');
            if(!existing) restored.prepare('INSERT INTO core_transitions VALUES (?,?,?,?,?,?)').run(transition.campaign,transition.generation,transition.action,transition.source_digest,transition.proof_digest,transition.verification_id);
        }
        // Historical readiness is audit evidence, never a readiness insert for
        // the new current generation. Preserve it without reopening an old gate.
        for(const row of displaced.prepare('SELECT * FROM generation_readiness WHERE campaign=?').all(campaign)) {
            const existing=restored.prepare('SELECT * FROM generation_readiness WHERE campaign=? AND generation=?').get(campaign,row.generation);
            if(existing && canonical(existing)!==canonical(row)) fail('restore-readiness-history-conflict');
            if(!existing) {
                const evidence=new CampaignRepository(restored).allocate('evidence',campaign);
                restored.prepare('INSERT INTO provenance VALUES (?,?,?,?,?,?)').run(campaign,evidence,null,'recovery-repair','host.restore-displaced-readiness',canonical({ format:'displaced-generation-readiness-v1',record:row }));
            }
        }
        for (const row of displaced.prepare('SELECT * FROM command_outcomes WHERE campaign=?').all(campaign)) {
            const old=restored.prepare('SELECT * FROM command_outcomes WHERE campaign=? AND domain=? AND mode=? AND logical_key=?').get(campaign,row.domain,row.mode,row.logical_key);
            if (old && (old.semantic_format!==row.semantic_format || old.semantic!==row.semantic || old.result!==row.result || old.content_version!==row.content_version)) fail('restore-outcome-conflict');
            if (!old) restored.prepare('INSERT INTO command_outcomes VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)').run(row.campaign,row.domain,row.mode,row.logical_key,row.command_id,row.semantic_format,row.semantic,row.semantic_digest,row.result,row.content_version,row.applied_owner,row.applied_epoch,'displaced');
        }
        preserveLegacyReplayEnvelopes({ restored,displaced,campaign });
        for(const row of displaced.prepare("SELECT * FROM adopted_legacy_file_intents WHERE campaign=? AND status='completed'").all(campaign)) {
            const old=restored.prepare('SELECT * FROM adopted_legacy_file_intents WHERE campaign=? AND operation_key=?').get(campaign,row.operation_key);
            if(old && canonical(old)!==canonical(row)) fail('restore-legacy-file-receipt-conflict');
            if(!old) {
                const columns=Object.keys(row);
                restored.prepare(`INSERT INTO adopted_legacy_file_intents (${columns.join(',')}) VALUES (${columns.map(()=>'?').join(',')})`).run(...columns.map(key=>row[key]));
            }
        }
        // Displaced legacy owner anchors are historical control evidence, not
        // active journals for the older fictional snapshot being restored.
        for(const anchor of displaced.prepare('SELECT * FROM legacy_owner_anchors WHERE campaign=?').all(campaign)) {
            const existing=restored.prepare('SELECT * FROM legacy_owner_anchors WHERE campaign=? AND epoch=?').get(campaign,anchor.epoch);
            if(existing && canonical(existing)!==canonical(anchor)) fail('restore-legacy-owner-anchor-conflict');
            if(!existing) {
                const evidence=new CampaignRepository(restored).allocate('evidence',campaign);
                restored.prepare('INSERT INTO provenance VALUES (?,?,?,?,?,?)').run(campaign,evidence,null,'recovery-repair','host.restore-displaced-legacy-owner-anchor',canonical({ format:'displaced-legacy-owner-anchor-v1',record:anchor }));
            }
        }
        for (const row of displaced.prepare('SELECT * FROM command_aliases WHERE campaign=?').all(campaign)) {
            const old=restored.prepare('SELECT * FROM command_aliases WHERE campaign=? AND alias=?').get(campaign,row.alias);
            if (old && canonical(old)!==canonical(row)) fail('restore-alias-conflict');
            if (!old) restored.prepare('INSERT INTO command_aliases VALUES (?,?,?,?,?)').run(row.campaign,row.alias,row.domain,row.mode,row.logical_key);
        }
        const fences=displaced.prepare('SELECT * FROM command_fences WHERE campaign=?').all(campaign);
        for (const preparation of displaced.prepare('SELECT * FROM acceptance_preparations WHERE campaign=?').all(campaign)) {
            const oldPreparation=restored.prepare('SELECT * FROM acceptance_preparations WHERE campaign=? AND operation_key=?').get(campaign,preparation.operation_key);
            if(oldPreparation && (oldPreparation.command_id!==preparation.command_id || oldPreparation.semantic!==preparation.semantic || oldPreparation.candidate!==preparation.candidate)) fail('restore-preparation-identity-conflict');
            if(!oldPreparation) restored.prepare("INSERT INTO acceptance_preparations(campaign,operation_key,command_id,semantic,candidate,inputs,status,disposition) VALUES (?,?,?,?,?,?,?,'displaced')").run(campaign,preparation.operation_key,preparation.command_id,preparation.semantic,preparation.candidate,preparation.inputs,preparation.status);
            const semantic=JSON.parse(preparation.semantic),command=semantic.command;
            fences.push({ campaign,domain:command.domainId,mode:command.idempotency.mode,logical_key:command.idempotency.mode==='caller-key'?command.idempotency.key:preparation.command_id,semantic_format:semantic.schema,semantic:preparation.semantic,disposition:'displaced-intent' });
        }
        for (const fence of fences) {
            const old=restored.prepare('SELECT * FROM command_fences WHERE campaign=? AND domain=? AND mode=? AND logical_key=?').get(campaign,fence.domain,fence.mode,fence.logical_key);
            if (old && (old.semantic!==fence.semantic || old.semantic_format!==fence.semantic_format)) fail('restore-intent-conflict');
            if (!old) restored.prepare('INSERT INTO command_fences VALUES (?,?,?,?,?,?,?)').run(campaign,fence.domain,fence.mode,fence.logical_key,fence.semantic_format,fence.semantic,fence.disposition);
        }
        if(!storageRename) restoreNarratorMetadata({ restored,displaced,campaign,generation,parentBackupDigest,imported:narratorImported });
        const first=previous.control[0].first_write?previous.control[0]:target.control[0],epoch=Math.max(target.control[0].epoch,previous.control[0].epoch)+1,controlGeneration=Math.max(target.control[0].control_generation,previous.control[0].control_generation)+1;
        if (target.control[0].first_write && previous.control[0].first_write && target.control[0].first_command!==previous.control[0].first_command) fail('restore-first-write-evidence-conflict');
        for (const row of target.control) restored.prepare('UPDATE domain_authority SET stage=?,owner=?,epoch=?,control_generation=?,first_write=?,first_command=?,first_commit=? WHERE campaign=? AND domain=?').run(legacyTarget?'legacy':first.first_write?'retired':'sqlite',legacyTarget?'legacy-runtime':CORE_OWNERS[row.domain],epoch,controlGeneration,first.first_write,first.first_command,first.first_commit,campaign,row.domain);
        if(legacyTarget) {
            const anchor=restored.prepare('SELECT * FROM legacy_owner_anchors WHERE campaign=? ORDER BY epoch DESC LIMIT 1').get(campaign);
            if(!anchor) fail('missing-legacy-owner-source-anchor');
            const token='adopted-legacy-storage-v1:'+digest({ campaign,incarnation:target.storage.incarnation,generation,nonce,epoch });
            restored.prepare('UPDATE adopted_legacy_control SET storage_token=?,version=version+1 WHERE campaign=?').run(token,campaign);
        }
        const maximum=Math.max(target.storage.commit_high_water,previous.storage.commit_high_water);
        restored.prepare("UPDATE campaign_storage SET generation=?,nonce=?,gate='recovery',commit_high_water=?,scene_high_water=?,lifecycle_version=?,state_version=? WHERE campaign=?").run(generation,nonce,maximum,Math.max(target.storage.scene_high_water,previous.storage.scene_high_water),Math.max(target.storage.lifecycle_version,previous.storage.lifecycle_version)+1,Math.max(target.storage.state_version,previous.storage.state_version)+1,campaign);
        const verification=new CampaignRepository(restored).allocate('evidence',campaign),proofDigest=digest({ target:target.semanticDigest,displaced:previous.semanticDigest });
        restored.prepare('INSERT INTO provenance VALUES (?,?,?,?,?,?)').run(campaign,verification,null,'recovery-repair','host.snapshot-restore',canonical({ parentBackupDigest,proofDigest,targetGeneration:target.storage.generation,targetSemanticDigest:target.semanticDigest,displacedGeneration:previous.storage.generation,displacedSemanticDigest:previous.semanticDigest }));
        restored.prepare('INSERT INTO core_transitions VALUES (?,?,?,?,?,?)').run(campaign,controlGeneration,'snapshot-restore',parentBackupDigest,proofDigest,verification);
        liveIntegrity(restored);
        return recoveryState(restored);
    });
}
export async function createRestoreGeneration({ sourceFile,displaced,generation,destination,parentBackupDigest }) {
    const source=openLiveCampaignDb({ file:sourceFile,mode:'inspect-readonly' });
    try { await source.backup(process.platform==='win32'?path.toNamespacedPath(destination):destination); } finally { source.close(); }
    const inspection=openLiveCampaignDb({ file:destination,mode:'inspect-readonly' });
    let binding;
    try { const state=recoveryState(inspection); binding={ campaignId:state.campaign,adoptionDigest:state.adoptionDigest,incarnation:state.storage.incarnation,generation:state.storage.generation,nonce:state.storage.nonce }; } finally { inspection.close(); }
    const restored=openLiveCampaignDb({ file:destination,mode:'open-live',binding });
    try { return mergeRestoreOperationalHistory({ restored,displaced,generation,parentBackupDigest }); } finally { restored.close(); }
}

/** Host-owned handles; exact planned currentness makes a lost commit resumable. */
export function mergeStagedRestore({ file,displacedFile,binding,nextBinding,parentBackupDigest,assertCurrent,narratorImported=false,lifecycleOperation }) {
    if(typeof assertCurrent!=='function') fail('restore-fence-required');
    const inspection=openLiveCampaignDb({ file,mode:'inspect-readonly' }); let actual;
    try { actual=new CampaignRepository(inspection).binding(); } finally { inspection.close(); }
    const fields=['campaignId','adoptionDigest','incarnation','generation','nonce'],portable=value=>Object.fromEntries(fields.map(key=>[key,value[key]]));
    const already=canonical(portable(actual))===canonical(nextBinding);
    if(fields.slice(0,3).some(key=>actual[key]!==binding[key]) || nextBinding.campaignId!==binding.campaignId || nextBinding.incarnation!==binding.incarnation || nextBinding.adoptionDigest!==binding.adoptionDigest) fail('restore-identity-conflict');
    const restored=openLiveCampaignDb({ file,mode:'open-live',binding:portable(actual) });
    const displaced=openLiveCampaignDb({ file:displacedFile,mode:'inspect-readonly',binding });
    try {
        assertCurrent();
        if(canonical(portable(new CampaignRepository(displaced).binding()))!==canonical(binding)) fail('restore-displaced-binding-conflict');
        if(already) {
            const state=recoveryState(restored),transition=restored.prepare('SELECT action,source_digest FROM core_transitions WHERE campaign=? AND generation=?').get(binding.campaignId,state.control[0].control_generation);
            if(transition?.action!=='snapshot-restore' || transition.source_digest!==parentBackupDigest || state.storage.gate!=='recovery') fail('restore-committed-state-conflict');
            return state;
        }
        return liveTransaction(restored,()=>{
            const state=mergeRestoreOperationalHistory({ restored,displaced,generation:nextBinding.generation,nonce:nextBinding.nonce,parentBackupDigest,narratorImported,lifecycleOperation });
            assertCurrent(); return state;
        });
    } finally { restored.close(); displaced.close(); }
}

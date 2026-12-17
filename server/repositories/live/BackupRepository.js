import path from 'node:path';
import { openLiveCampaignDb,liveIntegrity } from '../../db/liveCampaignDb.js';
import { canonical,digest,fail } from './value.js';
import { canonicalAssetReferences } from './RecoveryAssetRepository.js';

export function recoveryState(db) {
    liveIntegrity(db);
    const campaign=db.prepare('SELECT * FROM campaigns').get() ?? fail('missing-canonical-campaign');
    const control=db.prepare('SELECT * FROM domain_authority WHERE campaign=? ORDER BY domain').all(campaign.id);
    const storage=db.prepare('SELECT * FROM campaign_storage WHERE campaign=?').get(campaign.id);
    const head=db.prepare('SELECT * FROM canonical_head WHERE campaign=?').get(campaign.id);
    const tables=['identity_adoptions','adoption_sources','adoption_decisions','turns','turn_revisions','turn_revision_lineage','legacy_history_receipts','legacy_core_layout','accepted_message_links','working_message_links','draft_sets','draft_attempts','draft_revisions','draft_selection','draft_transitions','entities','entity_aliases','entity_control','presence','health_resources','conditions','items','item_ownership','command_outcomes','command_fences','command_aliases','acceptance_preparations','legacy_effect_batches','legacy_effect_steps','provenance','change_sets','change_set_records','dirty_artifacts','fts_sources','narrative_maintenance','core_transitions'];
    tables.push('commits','shadow_backlog','shadow_observations','shadow_verifications','turn_scene_aliases','runtime_aliases');
    tables.push('adopted_legacy_control','adopted_legacy_commands','adopted_legacy_file_intents');
    tables.push('shadow_operations','shadow_refreshes','shadow_identity_bindings','shadow_collection_holders','candidate_initial_payload','generation_readiness');
    tables.push('canonical_genesis');
    tables.push('legacy_owner_anchors','legacy_replay_envelopes');
    tables.push('narrator_authority','narrator_profiles','narrator_directions','narrator_scope_state','narrator_turn_bindings');
    const contents={};
    for (const table of tables) contents[table]=db.prepare(`SELECT * FROM ${table} WHERE campaign=?`).all(campaign.id).map(canonical).sort();
    const legacyAdapter=['legacy','shadow'].includes(control[0]?.stage) && contents.adopted_legacy_control.length>0;
    return { narratorControl:db.prepare('SELECT * FROM narrator_authority WHERE campaign=?').get(campaign.id) ?? null,campaign:campaign.id,adoptionDigest:campaign.adoption_digest,storage,head,control,legacyAdapter,semanticDigest:digest(contents) };
}
export class BackupRepository {
    constructor(db) { this.db=db; }
    state() { return recoveryState(this.db); }
    assetReferences() { return canonicalAssetReferences(this.db,this.state().campaign); }
    restoredAssetSource() {
        const storage=this.db.prepare('SELECT campaign,generation,gate FROM campaign_storage').get();
        if(storage.gate==='ready' && this.assetSourceCache?.generation===storage.generation) return this.assetSourceCache.value;
        let readiness=this.db.prepare('SELECT generation,proof,proof_digest FROM generation_readiness WHERE campaign=? AND generation=?').get(storage.campaign,storage.generation);
        const transition=this.db.prepare('SELECT action,source_digest FROM core_transitions WHERE campaign=? ORDER BY generation DESC LIMIT 1').get(storage.campaign);
        if(!readiness && storage.gate==='recovery' && transition?.action==='snapshot-restore') return transition.source_digest;
        if(!readiness && storage.gate==='recovery' && transition?.action==='campaign-copy') {
            const row=this.db.prepare("SELECT semantic FROM provenance WHERE campaign=? AND writer='host.campaign-copy'").get(storage.campaign);
            if(!row) fail('missing-copy-asset-lineage'); return JSON.parse(row.semantic).sourceArtifactDigest;
        }
        if(!readiness && storage.gate==='recovery' && transition?.action==='rollback') readiness=this.db.prepare('SELECT generation,proof,proof_digest FROM generation_readiness WHERE campaign=? ORDER BY control_generation DESC LIMIT 1').get(storage.campaign);
        if(!readiness && storage.gate==='recovery' && transition?.action==='commit-cutover') readiness=this.db.prepare('SELECT generation,proof,proof_digest FROM generation_readiness WHERE campaign=? ORDER BY control_generation DESC LIMIT 1').get(storage.campaign);
        if(!readiness && storage.gate==='recovery') {
            const upgrade=this.db.prepare("SELECT semantic FROM provenance WHERE campaign=? AND writer='host.schema-upgrade' AND json_extract(semantic,'$.generation')=?").get(storage.campaign,storage.generation);
            if(upgrade) readiness=this.db.prepare('SELECT generation,proof,proof_digest FROM generation_readiness WHERE campaign=? AND generation=?').get(storage.campaign,JSON.parse(upgrade.semantic).previousGeneration);
        }
        const seen=new Set(); let value=null;
        while(readiness) {
            if(seen.has(readiness.generation)) fail('cyclic-restored-asset-lineage'); seen.add(readiness.generation);
            const proof=JSON.parse(readiness.proof); if(digest(proof)!==readiness.proof_digest) fail('generation-readiness-proof-mismatch');
            if(proof.kind==='snapshot-restore') { value=proof.parentBackupDigest; break; }
            if(proof.kind==='campaign-copy') {
                const row=this.db.prepare("SELECT semantic FROM provenance WHERE campaign=? AND id=? AND writer='host.campaign-copy'").get(storage.campaign,proof.evidenceId);
                if(!row) fail('missing-copy-asset-lineage'); value=JSON.parse(row.semantic).sourceArtifactDigest; break;
            }
            if(proof.kind==='schema-upgrade') {
                const row=this.db.prepare("SELECT semantic FROM provenance WHERE campaign=? AND id=? AND writer='host.schema-upgrade'").get(storage.campaign,proof.evidenceId);
                if(!row) fail('missing-restored-asset-lineage');
                const previous=JSON.parse(row.semantic).previousGeneration;
                readiness=this.db.prepare('SELECT generation,proof,proof_digest FROM generation_readiness WHERE campaign=? AND generation=?').get(storage.campaign,previous);
                if(!readiness) fail('missing-restored-asset-lineage'); continue;
            }
            if(proof.kind!=='legacy-rollback' && proof.kind!==undefined) break;
            const previous=this.db.prepare('SELECT generation,proof,proof_digest FROM generation_readiness WHERE campaign=? AND generation=?').get(storage.campaign,proof.preProof.sourceGeneration);
            if(!previous && proof.kind==='legacy-rollback') fail('missing-restored-asset-lineage');
            readiness=previous;
        }
        if(storage.gate==='ready') this.assetSourceCache={ generation:storage.generation,value }; return value;
    }
    assertReconciled() {
        const campaign=this.state().campaign;
        if(this.db.prepare("SELECT 1 FROM legacy_effect_batches WHERE campaign=? AND status<>'completed' LIMIT 1").get(campaign)) fail('required-legacy-effects-unresolved');
        if(this.db.prepare("SELECT 1 FROM acceptance_preparations WHERE campaign=? AND disposition='current' AND status='prepared' LIMIT 1").get(campaign)) fail('acceptance-recovery-required');
        if(this.db.prepare("SELECT 1 FROM adopted_legacy_commands WHERE campaign=? AND (status<>'completed' OR acknowledged=0) LIMIT 1").get(campaign)) fail('acceptance-recovery-required');
        if(this.db.prepare("SELECT 1 FROM adopted_legacy_file_intents WHERE campaign=? AND status='pending' LIMIT 1").get(campaign)) fail('legacy-file-recovery-required');
    }
    async backup(file) {
        if (this.db.inTransaction) fail('backup-inside-transaction');
        const before=this.state();
        await this.db.backup(process.platform==='win32'?path.toNamespacedPath(file):file);
        const after=this.state();
        if (canonical(before)!==canonical(after)) fail('backup-source-changed');
        const copy=openLiveCampaignDb({ file,mode:'inspect-readonly' });
        try { if (canonical(recoveryState(copy))!==canonical(before)) fail('backup-state-mismatch'); } finally { copy.close(); }
        return before;
    }
}
export function inspectRecoveryState(file) {
    const db=openLiveCampaignDb({ file,mode:'inspect-readonly' });
    try { return recoveryState(db); } finally { db.close(); }
}

export function inspectRestoredAssetSource(file) {
    const db=openLiveCampaignDb({ file,mode:'inspect-readonly' });
    try { return new BackupRepository(db).restoredAssetSource(); } finally { db.close(); }
}

/** Recovery evidence may preserve an unresolved intent for diagnosis. A
 * playable restore must resolve it before any generation is published. */
export function inspectPlayableRecoveryState(file) {
    const db=openLiveCampaignDb({ file,mode:'inspect-readonly' });
    try {
        const repository=new BackupRepository(db),state=repository.state();
        repository.assertReconciled();
        const legacy=state.legacyAdapter && state.control.every(row=>row.stage==='legacy' && !row.first_write);
        if(state.storage.gate!=='ready' || !legacy && state.control.some(row=>!['sqlite','retired'].includes(row.stage))) fail('restore-requires-ready-sql-backup');
        if(db.prepare("SELECT 1 FROM acceptance_preparations WHERE campaign=? AND disposition='current' AND status<>'acknowledged' LIMIT 1").get(state.campaign)) fail('acceptance-recovery-required');
        return state;
    } finally { db.close(); }
}

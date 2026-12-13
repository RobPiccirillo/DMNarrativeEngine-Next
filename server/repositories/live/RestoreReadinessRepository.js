import { openLiveCampaignDb,liveTransaction } from '../../db/liveCampaignDb.js';
import { AuthorityRepository } from './AuthorityRepository.js';
import { recoveryState } from './BackupRepository.js';
import { canonical,digest,fail } from './value.js';

function proofChecksum(proof,campaign) {
    const { digest:checksum,...body }=proof ?? {};
    if(proof?.status!=='verified' || proof.campaign!==campaign || !/^[a-f0-9]{64}$/.test(proof.artifactDigest) || digest(body)!==checksum) fail('bound-generation-recovery-proof-required');
}

/** A restored generation keeps historical outcomes and the all-core latch.
 * Its readiness proves a new generation, rather than repeating cutover. */
export function openVerifiedRestoreReadiness({ file,binding,sourceDigest,parentBackupDigest,preProof,restoreProof,assertCurrent }) {
    if(typeof assertCurrent!=='function') fail('restore-fence-required');
    const db=openLiveCampaignDb({ file,mode:'open-live',binding });
    try { return liveTransaction(db,()=>{
        assertCurrent(); const state=recoveryState(db),campaign=binding.campaignId;
        const proof={ kind:'snapshot-restore',parentBackupDigest,preProof,cutoverProof:restoreProof },proofDigest=digest(proof);
        const transition=db.prepare('SELECT * FROM core_transitions WHERE campaign=? AND generation=?').get(campaign,state.control[0].control_generation);
        const legacy=state.legacyAdapter && state.control.every(row=>row.stage==='legacy' && !row.first_write);
        if(transition?.action!=='snapshot-restore' || transition.source_digest!==parentBackupDigest || !legacy && state.control.some(row=>!['sqlite','retired'].includes(row.stage)) || !['recovery','ready'].includes(state.storage.gate)) fail('restored-generation-required');
        proofChecksum(preProof,campaign); proofChecksum(restoreProof,campaign);
        const provenance=db.prepare('SELECT semantic FROM provenance WHERE campaign=? AND id=? AND origin=? AND writer=?').get(campaign,transition.verification_id,'recovery-repair','host.snapshot-restore');
        const evidence=provenance?JSON.parse(provenance.semantic):null;
        const inherited=evidence?db.prepare('SELECT source_digest FROM generation_readiness WHERE campaign=? AND generation=?').get(campaign,evidence.targetGeneration):null;
        if(!evidence || evidence.parentBackupDigest!==parentBackupDigest || inherited?.source_digest!==sourceDigest || preProof.sourceGeneration!==evidence.displacedGeneration || preProof.semanticDigest!==evidence.displacedSemanticDigest) fail('restore-displaced-recovery-proof-required');
        const prior=db.prepare('SELECT * FROM generation_readiness WHERE campaign=? AND generation=?').get(campaign,binding.generation);
        if(state.storage.gate==='ready') {
            if(!prior || prior.proof_digest!==proofDigest || prior.nonce!==binding.nonce || prior.source_digest!==sourceDigest) fail('missing-generation-readiness-proof');
            return state;
        }
        if(restoreProof.sourceGeneration!==binding.generation || restoreProof.controlGeneration!==state.control[0].control_generation || restoreProof.head!==state.head.sequence || restoreProof.semanticDigest!==state.semanticDigest) fail('stale-recovery-proof');
        db.prepare('INSERT INTO generation_readiness VALUES (?,?,?,?,?,?,?,?,?)').run(campaign,binding.generation,binding.nonce,state.control[0].control_generation,sourceDigest,preProof.artifactDigest,restoreProof.artifactDigest,canonical(proof),proofDigest);
        if(legacy) db.prepare("UPDATE campaign_storage SET gate='ready' WHERE campaign=?").run(campaign);
        else new AuthorityRepository(db,campaign).openReadiness(restoreProof);
        assertCurrent(); return recoveryState(db);
    }); } finally { db.close(); }
}

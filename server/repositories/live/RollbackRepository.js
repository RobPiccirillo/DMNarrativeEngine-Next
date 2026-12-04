import { openLiveCampaignDb,liveTransaction } from '../../db/liveCampaignDb.js';
import { CampaignRepository } from './CampaignRepository.js';
import { AuthorityRepository } from './AuthorityRepository.js';
import { AdoptedLegacyJournalRepository } from './AdoptedLegacyJournalRepository.js';
import { BackupRepository,recoveryState } from './BackupRepository.js';
import { canonical,digest,fail } from './value.js';

const fields=['campaignId','adoptionDigest','incarnation','generation','nonce'];
const portable=value=>Object.fromEntries(fields.map(key=>[key,value[key]]));
function validateProof(proof,state) {
    const { digest:checksum,...body }=proof ?? {};
    if(proof?.status!=='verified' || digest(body)!==checksum || !/^[a-f0-9]{64}$/.test(proof.artifactDigest) || proof.campaign!==state.campaign || proof.sourceGeneration!==state.storage.generation || proof.controlGeneration!==state.control[0].control_generation || proof.head!==state.head.sequence || proof.semanticDigest!==state.semanticDigest) fail('bound-generation-recovery-proof-required');
}

/** One whole-core prewrite reverse transition, retaining SQL replay authority. */
export function commitPrewriteRollback({ file,binding,nextBinding,sourceManifest,journalBytes,preProof,assertCurrent }) {
    if(typeof assertCurrent!=='function' || fields.slice(0,3).some(key=>nextBinding?.[key]!==binding[key]) || !nextBinding?.generation || nextBinding.generation===binding.generation || !nextBinding.nonce || nextBinding.nonce===binding.nonce) fail('rollback-currentness-rotation-required');
    const inspected=openLiveCampaignDb({ file,mode:'inspect-readonly' }); let actual;
    try { actual=portable(new CampaignRepository(inspected).binding()); } finally { inspected.close(); }
    const already=canonical(actual)===canonical(nextBinding);
    if(!already && canonical(actual)!==canonical(binding)) fail('rollback-storage-binding-conflict');
    const db=openLiveCampaignDb({ file,mode:'open-live',binding:actual });
    try { return liveTransaction(db,()=>{
        assertCurrent(); const authority=new AuthorityRepository(db,binding.campaignId),state=recoveryState(db),journal=new AdoptedLegacyJournalRepository(db,binding.campaignId);
        if(state.control.some(row=>row.first_write)) fail('rollback-prohibited');
        new BackupRepository(db).assertReconciled();
        if(already) {
            const latest=db.prepare('SELECT action,source_digest,proof_digest FROM core_transitions WHERE campaign=? ORDER BY generation DESC LIMIT 1').get(binding.campaignId);
            if(state.control.some(row=>row.stage!=='legacy') || state.storage.gate!=='recovery' || latest?.action!=='rollback' || latest.source_digest!==sourceManifest || latest.proof_digest!==preProof.digest) fail('rollback-committed-state-conflict');
            return { binding:nextBinding,state,control:journal.control() };
        }
        if(state.control.some(row=>row.stage!=='sqlite')) fail('rollback-requires-unwritten-sql');
        validateProof(preProof,state);
        if(db.prepare("SELECT 1 FROM acceptance_preparations WHERE campaign=? AND disposition='current' AND status<>'acknowledged' LIMIT 1").get(binding.campaignId)) fail('acceptance-recovery-required');
        const seal=db.prepare('SELECT source_seal FROM shadow_verifications WHERE campaign=? AND source_seal IS NOT NULL ORDER BY ordinal DESC LIMIT 1').get(binding.campaignId);
        if(!seal || JSON.parse(seal.source_seal).manifest.digest!==sourceManifest) fail('rollback-final-source-mismatch');
        authority.transition('rollback',{ sourceDigest:sourceManifest,proofDigest:preProof.digest,nextEpoch:state.control[0].epoch+1 });
        db.prepare("UPDATE campaign_storage SET generation=?,nonce=?,gate='recovery' WHERE campaign=?").run(nextBinding.generation,nextBinding.nonce,binding.campaignId);
        if(journalBytes===null) journal.bootstrapAbsent(sourceManifest); else journal.bootstrap(journalBytes,sourceManifest);
        assertCurrent(); return { binding:nextBinding,state:recoveryState(db),control:journal.control() };
    }); } finally { db.close(); }
}

export function openVerifiedLegacyReadiness({ file,binding,sourceDigest,preProof,legacyProof,assertCurrent }) {
    if(typeof assertCurrent!=='function') fail('rollback-fence-required');
    const db=openLiveCampaignDb({ file,mode:'open-live',binding });
    try { return liveTransaction(db,()=>{
        assertCurrent(); const state=recoveryState(db),proof={ kind:'legacy-rollback',preProof,cutoverProof:legacyProof },proofDigest=digest(proof);
        const latest=db.prepare('SELECT * FROM core_transitions WHERE campaign=? ORDER BY generation DESC LIMIT 1').get(binding.campaignId),journal=new AdoptedLegacyJournalRepository(db,binding.campaignId);
        if(state.control.some(row=>row.stage!=='legacy' || row.first_write) || latest?.action!=='rollback' || latest.source_digest!==sourceDigest || latest.proof_digest!==preProof.digest || journal.control().source_digest!==sourceDigest || !['recovery','ready'].includes(state.storage.gate)) fail('verified-prewrite-rollback-required');
        if(state.storage.gate==='ready') {
            const row=db.prepare('SELECT proof_digest FROM generation_readiness WHERE campaign=? AND generation=?').get(binding.campaignId,binding.generation);
            if(row?.proof_digest!==proofDigest) fail('missing-generation-readiness-proof'); return state;
        }
        validateProof(legacyProof,state);
        const { digest:checksum,...body }=preProof;
        if(digest(body)!==checksum || preProof.campaign!==state.campaign || preProof.controlGeneration!==state.control[0].control_generation-1) fail('pre-rollback-recovery-proof-required');
        db.prepare('INSERT INTO generation_readiness VALUES (?,?,?,?,?,?,?,?,?)').run(binding.campaignId,binding.generation,binding.nonce,state.control[0].control_generation,sourceDigest,preProof.artifactDigest,legacyProof.artifactDigest,canonical(proof),proofDigest);
        db.prepare("UPDATE campaign_storage SET gate='ready' WHERE campaign=?").run(binding.campaignId);
        assertCurrent(); return recoveryState(db);
    }); } finally { db.close(); }
}

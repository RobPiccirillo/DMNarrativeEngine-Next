import { openLiveCampaignDb,liveTransaction } from '../../db/liveCampaignDb.js';
import { AuthorityRepository } from './AuthorityRepository.js';
import { CampaignRepository } from './CampaignRepository.js';
import { ShadowRepository } from './ShadowRepository.js';
import { recoveryState,BackupRepository } from './BackupRepository.js';
import { canonical,digest,fail } from './value.js';

const bindingFields=['campaignId','adoptionDigest','incarnation','generation','nonce'];
const portable=allocator=>Object.fromEntries(bindingFields.map(key=>[key,allocator.binding()[key]]));
/** Inspect only the exact generation named by a durable conversion receipt. */
export function assertResumableCutover({ file,binding,sourceDigest }) {
    const db=openLiveCampaignDb({ file,mode:'inspect-readonly',binding });
    try {
        if(canonical(portable(new CampaignRepository(db)))!==canonical(binding)) fail('cutover-resume-binding-conflict');
        const state=recoveryState(db);
        if(state.control.some(row=>row.first_write || !['shadow','sqlite'].includes(row.stage)) || !['candidate','frozen','recovery','ready'].includes(state.storage.gate)) fail('cutover-resume-state-conflict');
        const transition=db.prepare('SELECT action,source_digest FROM core_transitions WHERE campaign=? ORDER BY generation DESC LIMIT 1').get(binding.campaignId);
        if(['prepare-cutover','commit-cutover'].includes(transition?.action) && transition.source_digest!==sourceDigest) fail('cutover-source-seal-mismatch');
        new BackupRepository(db).assertReconciled();
        if(db.prepare("SELECT 1 FROM acceptance_preparations WHERE campaign=? AND disposition='current' AND status<>'acknowledged' LIMIT 1").get(binding.campaignId)) fail('acceptance-recovery-required');
        return state;
    } finally { db.close(); }
}
function verifiedProof(proof,state) {
    const { digest:checksum,...body }=proof ?? {};
    if(proof?.status!=='verified' || !proof.artifactDigest || digest(body)!==checksum || proof.campaign!==state.campaign || proof.head!==state.head.sequence || proof.controlGeneration!==state.control[0].control_generation || proof.sourceGeneration!==state.storage.generation || proof.semanticDigest!==state.semanticDigest) fail('bound-generation-recovery-proof-required');
}

/** Named lifecycle operations only. No caller-controlled SQL or gameplay handle. */
export function prepareVerifiedCutover({ file,binding,source,manifest,remainderDigest,assertCurrent }) {
    if(typeof assertCurrent!=='function') fail('cutover-fence-required');
    const db=openLiveCampaignDb({ file,mode:'open-live',binding });
    try { return liveTransaction(db,()=>{
        assertCurrent();
        const authority=new AuthorityRepository(db,binding.campaignId),storage=new CampaignRepository(db).binding();
        if(authority.rows().some(row=>row.stage!=='shadow' || row.first_write)) fail('cutover-requires-unwritten-shadow');
        if(storage.gate==='frozen') {
            const latest=db.prepare('SELECT * FROM core_transitions WHERE campaign=? ORDER BY generation DESC LIMIT 1').get(binding.campaignId);
            if(latest?.action!=='prepare-cutover' || latest.source_digest!==manifest) fail('cutover-preparation-conflict');
            return recoveryState(db);
        }
        const shadow=new ShadowRepository(db,binding.campaignId),status=shadow.status(source,{ currentRemainderDigest:()=>remainderDigest });
        if(!status.ready) fail('verified-current-shadow-required');
        const proof=db.prepare('SELECT source_seal FROM shadow_verifications WHERE campaign=? ORDER BY rowid DESC LIMIT 1').get(binding.campaignId);
        if(JSON.parse(proof.source_seal).manifest.digest!==manifest) fail('cutover-source-seal-mismatch');
        authority.transition('verify',{ sourceDigest:manifest,proofDigest:status.proof });
        authority.transition('prepare-cutover',{ sourceDigest:manifest }); assertCurrent();
        return recoveryState(db);
    }); } finally { db.close(); }
}

export function commitVerifiedCutover({ file,binding,generation,nonce,preProof,sourceDigest,assertCurrent }) {
    if(typeof assertCurrent!=='function' || typeof generation!=='string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(generation) || generation===binding.generation || typeof nonce!=='string' || nonce===binding.nonce) fail('cutover-currentness-rotation-required');
    // After a committed/lost response the planned generation is independently
    // inspected; it is never reopened using an obsolete binding.
    const inspected=openLiveCampaignDb({ file,mode:'inspect-readonly' }); let actual;
    try { actual=portable(new CampaignRepository(inspected)); } finally { inspected.close(); }
    const next={ ...binding,generation,nonce },already=canonical(actual)===canonical(next);
    if(!already && canonical(actual)!==canonical(binding)) fail('cutover-generation-binding-conflict');
    const db=openLiveCampaignDb({ file,mode:'open-live',binding:actual });
    try { return liveTransaction(db,()=>{
        assertCurrent(); const authority=new AuthorityRepository(db,binding.campaignId),rows=authority.rows();
        if(already) {
            const latest=db.prepare('SELECT * FROM core_transitions WHERE campaign=? ORDER BY generation DESC LIMIT 1').get(binding.campaignId);
            if(rows.some(row=>row.stage!=='sqlite' || row.first_write) || new CampaignRepository(db).binding().gate!=='recovery' || latest.action!=='commit-cutover' || latest.source_digest!==sourceDigest) fail('cutover-committed-state-conflict');
            return { binding:next,state:recoveryState(db),status:'already-committed' };
        }
        const before=recoveryState(db); verifiedProof(preProof,before);
        if(before.storage.gate!=='frozen' || rows.some(row=>row.stage!=='shadow' || row.first_write)) fail('prepared-shadow-required');
        const latest=db.prepare('SELECT * FROM core_transitions WHERE campaign=? ORDER BY generation DESC LIMIT 1').get(binding.campaignId);
        if(latest.action!=='prepare-cutover' || latest.source_digest!==sourceDigest) fail('cutover-source-seal-mismatch');
        authority.transition('commit-cutover',{ sourceDigest,nextEpoch:rows[0].epoch+1 });
        db.prepare('UPDATE campaign_storage SET generation=?,nonce=? WHERE campaign=?').run(generation,nonce,binding.campaignId);
        assertCurrent();
        return { binding:next,state:recoveryState(db),status:'committed' };
    }); } finally { db.close(); }
}

export function openVerifiedCutoverReadiness({ file,binding,proof,preProof,assertCurrent }) {
    if(typeof assertCurrent!=='function') fail('cutover-fence-required');
    const db=openLiveCampaignDb({ file,mode:'open-live',binding });
    try { return liveTransaction(db,()=>{
        assertCurrent(); const state=recoveryState(db),sealed={ preProof,cutoverProof:proof },proofDigest=digest(sealed);
        const prior=db.prepare('SELECT * FROM generation_readiness WHERE campaign=? AND generation=?').get(binding.campaignId,binding.generation);
        if(!['recovery','ready'].includes(state.storage.gate) || state.control.some(row=>row.stage!=='sqlite' || row.first_write)) fail('unwritten-cutover-recovery-required');
        if(state.storage.gate==='ready') {
            if(!prior || prior.proof_digest!==proofDigest || prior.nonce!==binding.nonce) fail('missing-generation-readiness-proof');
            return state;
        }
        verifiedProof(proof,state);
        const { digest:preChecksum,...preBody }=preProof ?? {};
        if(preProof?.status!=='verified' || digest(preBody)!==preChecksum || preProof.campaign!==state.campaign || preProof.controlGeneration!==state.control[0].control_generation-1 || !/^[a-f0-9]{64}$/.test(preProof.artifactDigest)) fail('pre-cutover-recovery-proof-required');
        const transition=db.prepare('SELECT source_digest FROM core_transitions WHERE campaign=? AND generation=?').get(binding.campaignId,state.control[0].control_generation);
        db.prepare('INSERT INTO generation_readiness VALUES (?,?,?,?,?,?,?,?,?)').run(binding.campaignId,binding.generation,binding.nonce,state.control[0].control_generation,transition.source_digest,preProof.artifactDigest,proof.artifactDigest,canonical(sealed),proofDigest);
        new AuthorityRepository(db,binding.campaignId).openReadiness(proof); assertCurrent();
        return recoveryState(db);
    }); } finally { db.close(); }
}

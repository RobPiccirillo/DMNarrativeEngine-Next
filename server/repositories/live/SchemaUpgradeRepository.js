import { inspectLiveUpgradeSource,upgradeLiveCampaignCopy,verifyLiveUpgradeSourceEvidence,openLiveCampaignDb,liveTransaction } from '../../db/liveCampaignDb.js';
import { BackupRepository,recoveryState } from './BackupRepository.js';
import { CampaignRepository } from './CampaignRepository.js';
import { AuthorityRepository } from './AuthorityRepository.js';
import { canonical,digest,fail } from './value.js';

// Host lifecycle code receives immutable inventories, never migration handles.
export const inspectSchemaUpgradeSource=options=>inspectLiveUpgradeSource(options);
export const createSchemaUpgradeCopy=options=>upgradeLiveCampaignCopy(options);
export const verifySchemaUpgradeEvidenceSource=options=>verifyLiveUpgradeSourceEvidence(options);

export function openSchemaUpgradeRecovery({ file,binding }) {
    const db=openLiveCampaignDb({ file,binding,mode:'open-live' }),repository=new BackupRepository(db);
    return Object.freeze({ state:()=>repository.state(),assetReferences:()=>repository.assetReferences(),restoredAssetSource:()=>repository.restoredAssetSource(),assertReconciled:()=>repository.assertReconciled(),backup:destination=>repository.backup(destination),close:()=>db.close() });
}

function assertProof(proof,campaign) {
    const { digest:checksum,...body }=proof ?? {};
    if(proof?.status!=='verified' || proof.campaign!==campaign || digest(body)!==checksum) fail('schema-upgrade-recovery-proof-required');
}
/** Only operational currentness/provenance changes after a verified migration.
 * Fiction, commands, sequence high-water, owner/epoch and latch remain intact. */
export function rebindSchemaUpgradeCopy({ file,binding,nextBinding,sourceInventory,preProof,assertCurrent }) {
    if(typeof assertCurrent!=='function' || ['campaignId','adoptionDigest','incarnation'].some(key=>binding[key]!==nextBinding[key]) || binding.generation===nextBinding.generation || binding.nonce===nextBinding.nonce) fail('invalid-schema-upgrade-binding');
    const inspection=openLiveCampaignDb({ file,mode:'inspect-readonly' }); let actual;
    try { actual=new CampaignRepository(inspection).binding(); } finally { inspection.close(); }
    const fields=['campaignId','adoptionDigest','incarnation','generation','nonce'],scope=value=>Object.fromEntries(fields.map(key=>[key,value[key]]));
    const already=canonical(scope(actual))===canonical(nextBinding);
    if(!already && canonical(scope(actual))!==canonical(binding)) fail('schema-upgrade-copy-binding-conflict');
    const db=openLiveCampaignDb({ file,binding:scope(actual),mode:'open-live' });
    try { return liveTransaction(db,()=>{
        assertCurrent(); assertProof(preProof,binding.campaignId);
        const state=recoveryState(db);
        if(already) {
            const rows=db.prepare("SELECT id,semantic FROM provenance WHERE campaign=? AND writer='host.schema-upgrade' AND json_extract(semantic,'$.generation')=?").all(binding.campaignId,nextBinding.generation);
            if(rows.length!==1) fail('missing-schema-upgrade-decision');
            const evidence=JSON.parse(rows[0].semantic);
            if(evidence.sourceInventoryDigest!==sourceInventory.digest || evidence.preProofDigest!==preProof.digest || state.storage.gate!=='recovery') fail('schema-upgrade-decision-conflict');
            return { state,evidenceId:rows[0].id,evidence };
        }
        if(state.storage.gate!=='ready' || state.control.some(row=>!['sqlite','retired'].includes(row.stage)) || preProof.sourceGeneration!==binding.generation || preProof.semanticDigest!==state.semanticDigest || preProof.controlGeneration!==state.control[0].control_generation || preProof.head!==state.head.sequence || !preProof.schemaUpgradeSources?.some(row=>row.inventoryDigest===sourceInventory.digest && row.generation===binding.generation)) fail('schema-upgrade-source-proof-conflict');
        new BackupRepository(db).assertReconciled();
        const evidence={ format:'schema-upgrade-decision-v1',sourceInventoryDigest:sourceInventory.digest,fromVersion:sourceInventory.version,toVersion:23,previousGeneration:binding.generation,generation:nextBinding.generation,preProofDigest:preProof.digest,previousSemanticDigest:state.semanticDigest };
        const evidenceId=new CampaignRepository(db).allocate('evidence',binding.campaignId);
        db.prepare('INSERT INTO provenance VALUES (?,?,?,?,?,?)').run(binding.campaignId,evidenceId,null,'recovery-repair','host.schema-upgrade',canonical(evidence));
        db.prepare("UPDATE campaign_storage SET generation=?,nonce=?,gate='recovery',state_version=state_version+1,lifecycle_version=lifecycle_version+1 WHERE campaign=?").run(nextBinding.generation,nextBinding.nonce,binding.campaignId);
        assertCurrent(); return { state:recoveryState(db),evidenceId,evidence };
    }); } finally { db.close(); }
}

export function openSchemaUpgradeReadiness({ file,binding,sourceDigest,evidenceId,preProof,upgradeProof,assertCurrent }) {
    if(typeof assertCurrent!=='function') fail('schema-upgrade-fence-required');
    const db=openLiveCampaignDb({ file,binding,mode:'open-live' });
    try { return liveTransaction(db,()=>{
        assertCurrent(); assertProof(preProof,binding.campaignId); assertProof(upgradeProof,binding.campaignId);
        const state=recoveryState(db),row=db.prepare("SELECT semantic FROM provenance WHERE campaign=? AND id=? AND origin='recovery-repair' AND writer='host.schema-upgrade'").get(binding.campaignId,evidenceId),evidence=row?JSON.parse(row.semantic):null;
        if(!evidence || evidence.generation!==binding.generation || evidence.preProofDigest!==preProof.digest || evidence.previousSemanticDigest!==preProof.semanticDigest || evidence.previousGeneration!==preProof.sourceGeneration) fail('schema-upgrade-decision-conflict');
        const prior=db.prepare('SELECT source_digest FROM generation_readiness WHERE campaign=? AND generation=?').get(binding.campaignId,evidence.previousGeneration);
        if(prior?.source_digest!==sourceDigest || upgradeProof.sourceGeneration!==binding.generation || upgradeProof.controlGeneration!==state.control[0].control_generation || upgradeProof.head!==state.head.sequence || !upgradeProof.schemaUpgradeSources?.some(source=>source.inventoryDigest===evidence.sourceInventoryDigest)) fail('schema-upgrade-generation-proof-conflict');
        const proof={ kind:'schema-upgrade',evidenceId,preProof,cutoverProof:upgradeProof },proofDigest=digest(proof),ready=db.prepare('SELECT * FROM generation_readiness WHERE campaign=? AND generation=?').get(binding.campaignId,binding.generation);
        if(state.storage.gate==='ready') {
            if(!ready || ready.proof_digest!==proofDigest || ready.nonce!==binding.nonce) fail('missing-generation-readiness-proof'); return state;
        }
        if(state.storage.gate!=='recovery' || state.semanticDigest!==upgradeProof.semanticDigest) fail('stale-schema-upgrade-proof');
        db.prepare('INSERT INTO generation_readiness VALUES (?,?,?,?,?,?,?,?,?)').run(binding.campaignId,binding.generation,binding.nonce,state.control[0].control_generation,sourceDigest,preProof.artifactDigest,upgradeProof.artifactDigest,canonical(proof),proofDigest);
        new AuthorityRepository(db,binding.campaignId).openReadiness(upgradeProof); assertCurrent(); return recoveryState(db);
    }); } finally { db.close(); }
}

import { CampaignRepository } from './CampaignRepository.js';
import { canonical,digest,fail } from './value.js';
import { readGenesisEvidence } from './GenesisRepository.js';
import { openLiveCampaignDb } from '../../db/liveCampaignDb.js';

/** Small immutable discovery/readiness records, separate from fictional values. */
export class AuthorityEvidenceRepository {
    constructor(db,campaign) { this.db=db; this.campaign=campaign; }
    adoption() {
        const db=this.db,campaign=this.campaign,storage=new CampaignRepository(db).binding();
        const genesis=readGenesisEvidence(db,campaign);
        if(genesis) return { manifest:genesis.digest,adoptionDigest:storage.adoptionDigest };
        const decisions=db.prepare('SELECT * FROM adoption_decisions WHERE campaign=? ORDER BY id').all(campaign);
        const anchor=decisions.find(row=>row.id==='legacy-head-binding');
        if(!anchor) fail('missing-adoption-evidence');
        const manifest=JSON.parse(anchor.evidence).sourceManifest;
        const mappings=db.prepare('SELECT * FROM identity_adoptions WHERE campaign=? ORDER BY source,locator,kind').all(campaign);
        const expected=digest({ format:'canonical-adoption-ledger-v1',campaign,manifest,incarnation:storage.incarnation,mappings,decisions });
        if(expected!==storage.adoptionDigest || !/^[a-f0-9]{64}$/.test(manifest)) fail('adoption-ledger-binding-mismatch');
        const sources=db.prepare('SELECT manifest,source,hash,bytes FROM adoption_sources WHERE campaign=?').all(campaign);
        if(!sources.length || sources.some(row=>row.manifest!==manifest) || mappings.some(row=>!sources.some(source=>source.manifest===row.manifest && source.source===row.source && source.hash===row.source_version))) fail('missing-adoption-source-binding');
        return { manifest,adoptionDigest:storage.adoptionDigest };
    }
    readiness() {
        const db=this.db,campaign=this.campaign,storage=new CampaignRepository(db).binding();
        const row=db.prepare('SELECT * FROM generation_readiness WHERE campaign=? AND generation=?').get(campaign,storage.generation);
        if(!row || row.nonce!==storage.nonce) fail('missing-generation-readiness-proof');
        const proof=JSON.parse(row.proof);
        if(digest(proof)!==row.proof_digest) fail('generation-readiness-proof-mismatch');
        for(const [index,value] of [proof.preProof,proof.cutoverProof].entries()) {
            const { digest:checksum,...body }=value ?? {};
            if(value?.status!=='verified' || !(proof.kind==='campaign-copy' && index===0) && value.campaign!==campaign || digest(body)!==checksum) fail('generation-readiness-proof-mismatch');
        }
        const cutover=proof.cutoverProof,transition=db.prepare('SELECT action,source_digest,proof_digest FROM core_transitions WHERE campaign=? AND generation=?').get(campaign,row.control_generation);
        if(cutover.controlGeneration!==row.control_generation || cutover.sourceGeneration!==storage.generation || cutover.artifactDigest!==row.cutover_artifact || proof.preProof.artifactDigest!==row.pre_artifact) fail('generation-readiness-control-mismatch');
        if(proof.kind==='campaign-copy') {
            const provenance=db.prepare("SELECT semantic FROM provenance WHERE campaign=? AND id=? AND origin='import' AND writer='host.campaign-copy'").get(campaign,proof.evidenceId),copy=provenance?JSON.parse(provenance.semantic):null;
            const { digest:checksum,...body }=copy ?? {};
            if(!copy || digest(body)!==checksum || copy.campaignId!==campaign || copy.sourceCampaign===campaign || copy.sourceCampaign!==proof.preProof.campaign || copy.sourceSemanticDigest!==proof.preProof.semanticDigest || copy.sourceArtifactDigest!==proof.preProof.artifactDigest || transition?.action!=='snapshot-restore' || transition.source_digest!==copy.sourceArtifactDigest || transition.proof_digest!==copy.digest) fail('generation-readiness-control-mismatch');
        } else if(proof.kind==='snapshot-restore') {
            if(transition?.action!=='snapshot-restore' || transition.source_digest!==proof.parentBackupDigest) fail('generation-readiness-control-mismatch');
            const control=db.prepare('SELECT verification_id FROM core_transitions WHERE campaign=? AND generation=?').get(campaign,row.control_generation);
            const provenance=db.prepare("SELECT semantic FROM provenance WHERE campaign=? AND id=? AND origin='recovery-repair' AND writer='host.snapshot-restore'").get(campaign,control.verification_id);
            const evidence=provenance?JSON.parse(provenance.semantic):null;
            const inherited=evidence?db.prepare('SELECT source_digest FROM generation_readiness WHERE campaign=? AND generation=?').get(campaign,evidence.targetGeneration):null;
            if(!evidence || inherited?.source_digest!==row.source_digest || evidence.parentBackupDigest!==proof.parentBackupDigest || evidence.displacedGeneration!==proof.preProof.sourceGeneration || evidence.displacedSemanticDigest!==proof.preProof.semanticDigest) fail('generation-readiness-control-mismatch');
        } else if(proof.kind==='schema-upgrade') {
            const provenance=db.prepare("SELECT semantic FROM provenance WHERE campaign=? AND id=? AND origin='recovery-repair' AND writer='host.schema-upgrade'").get(campaign,proof.evidenceId),evidence=provenance?JSON.parse(provenance.semantic):null;
            const inherited=evidence?db.prepare('SELECT source_digest,control_generation FROM generation_readiness WHERE campaign=? AND generation=?').get(campaign,evidence.previousGeneration):null;
            if(!evidence || evidence.format!=='schema-upgrade-decision-v1' || evidence.generation!==storage.generation || inherited?.source_digest!==row.source_digest || inherited.control_generation!==row.control_generation || evidence.preProofDigest!==proof.preProof.digest || evidence.previousGeneration!==proof.preProof.sourceGeneration || evidence.previousSemanticDigest!==proof.preProof.semanticDigest || !proof.preProof.schemaUpgradeSources?.some(source=>source.inventoryDigest===evidence.sourceInventoryDigest && source.preservation==='verified-existing-table-data') || !cutover.schemaUpgradeSources?.some(source=>source.inventoryDigest===evidence.sourceInventoryDigest)) fail('generation-readiness-control-mismatch');
        } else if(proof.kind==='legacy-rollback') {
            const control=db.prepare('SELECT source_digest FROM adopted_legacy_control WHERE campaign=?').get(campaign);
            if(transition?.action!=='rollback' || transition.source_digest!==row.source_digest || transition.proof_digest!==proof.preProof.digest || proof.preProof.controlGeneration!==row.control_generation-1 || control?.source_digest!==row.source_digest) fail('generation-readiness-control-mismatch');
        } else if(proof.kind==='new-empty-genesis') {
            const genesis=readGenesisEvidence(db,campaign);
            if(!genesis || genesis.digest!==row.source_digest || transition?.action!=='commit-cutover' || transition.source_digest!==genesis.digest || canonical(proof.preProof)!==canonical(proof.cutoverProof)) fail('generation-readiness-control-mismatch');
        } else if(proof.kind!==undefined || transition?.action!=='commit-cutover' || transition.source_digest!==row.source_digest) fail('generation-readiness-control-mismatch');
        const binding=Object.fromEntries(['campaignId','adoptionDigest','incarnation','generation','nonce'].map(key=>[key,storage[key]]));
        const body={ format:'whole-core-readiness-v1',binding,sourceDigest:row.source_digest,...proof };
        return JSON.parse(canonical({ ...body,digest:digest(body) }));
    }
}

export function readRetainedReadiness({ file,binding }) {
    const db=openLiveCampaignDb({ file,mode:'inspect-readonly',binding });
    try { return new AuthorityEvidenceRepository(db,binding.campaignId).readiness(); }
    finally { db.close(); }
}

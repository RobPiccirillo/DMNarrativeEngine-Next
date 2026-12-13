import fs from 'node:fs';
import { openLiveCampaignDb,liveTransaction,LIVE_MIGRATIONS } from '../../db/liveCampaignDb.js';
import { CampaignRepository } from './CampaignRepository.js';
import { AuthorityRepository } from './AuthorityRepository.js';
import { recoveryState } from './BackupRepository.js';
import { CORE_DOMAINS,canonical,digest,fail } from './value.js';

export function genesisBindingDigest(manifest) {
    return digest({ format:'canonical-genesis-binding-v1',manifest:manifest.digest,campaignId:manifest.campaignId,incarnation:manifest.incarnation });
}

export function readGenesisEvidence(db,campaign) {
    const row=db.prepare('SELECT * FROM canonical_genesis WHERE campaign=?').get(campaign);
    if(!row) return null;
    const manifest=JSON.parse(row.manifest),{ digest:checksum,...body }=manifest;
    const binding=new CampaignRepository(db).binding();
    if(manifest.format!=='canonical-empty-genesis-v1' || digest(body)!==checksum || checksum!==row.manifest_digest || manifest.campaignId!==campaign || manifest.incarnation!==binding.incarnation || genesisBindingDigest(manifest)!==binding.adoptionDigest || row.operation_key!==manifest.requestId || canonical(manifest.domains)!==canonical(CORE_DOMAINS) || canonical(manifest.source)!==canonical({ kind:'new-empty',historicalSources:0 }) || manifest.head!==null || !Number.isSafeInteger(manifest.schemaVersion) || manifest.schemaVersion<20 || manifest.schemaVersion>LIVE_MIGRATIONS.length) fail('invalid-canonical-genesis-evidence');
    return manifest;
}

/** Direct empty initialization, with no snapshot import, aliases, invented
 * historical records or fictional writes. All control transitions share a tx. */
export function initializeEmptyCanonical({ file,incarnation,generation,nonce,requestId,displayName,assertEmpty,boundary=()=>{} }) {
    if(typeof assertEmpty!=='function' || ![incarnation,generation,nonce,requestId].every(value=>typeof value==='string' && /^[a-zA-Z0-9_-]{1,100}$/.test(value)) || typeof displayName!=='string' || displayName.length>4000) fail('invalid-empty-genesis-request');
    assertEmpty(); const exists=fs.existsSync(file),db=openLiveCampaignDb({ file,mode:exists?'inspect-readonly':'create-candidate' });
    try {
        if(exists) {
            if(!db.prepare('SELECT 1 FROM campaigns').get()) {
                for(const table of ['campaign_storage','domain_authority','commits','canonical_head','canonical_genesis','identity_adoptions','adoption_sources','adoption_decisions','entities','turns','draft_sets','command_outcomes']) if(db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get()) fail('uninitialized-genesis-has-owned-data');
                fail('empty-genesis-initialization-not-committed');
            }
            const binding=new CampaignRepository(db).binding(),manifest=readGenesisEvidence(db,binding.campaignId);
            if(!manifest || ['incarnation','generation','nonce','requestId','displayName'].some(key=>manifest[key]!==({ incarnation,generation,nonce,requestId,displayName })[key])) fail('empty-genesis-operation-conflict');
            const state=recoveryState(db);
            if(state.storage.gate!=='recovery' || state.control.some(row=>row.stage!=='sqlite' || row.first_write)) fail('empty-genesis-already-published');
            assertEmpty(); return { binding,manifest,state };
        }
        boundary('empty-campaign-schema-created');
        return liveTransaction(db,()=>{
            assertEmpty(); const allocator=new CampaignRepository(db),campaign=allocator.initialize({ adoptionDigest:'initializing-empty-genesis',incarnation,generation,nonce,displayName });
            const body={ format:'canonical-empty-genesis-v1',campaignId:campaign,incarnation,generation,nonce,requestId,displayName,schemaVersion:LIVE_MIGRATIONS.length,source:{ kind:'new-empty',historicalSources:0 },head:null,domains:CORE_DOMAINS };
            const manifest={ ...body,digest:digest(body) },adoptionDigest=genesisBindingDigest(manifest);
            db.prepare('UPDATE campaigns SET adoption_digest=? WHERE id=?').run(adoptionDigest,campaign);
            db.prepare('INSERT INTO canonical_genesis VALUES (?,?,?,?)').run(campaign,manifest.digest,canonical(manifest),requestId);
            const authority=new AuthorityRepository(db,campaign);
            authority.transition('verify',{ sourceDigest:manifest.digest,proofDigest:digest({ format:'verified-empty-genesis-v1',manifest:manifest.digest }) });
            authority.transition('prepare-cutover',{ sourceDigest:manifest.digest });
            authority.transition('commit-cutover',{ sourceDigest:manifest.digest,nextEpoch:2 });
            boundary('empty-campaign-before-genesis-commit');
            assertEmpty(); return { binding:allocator.binding(),manifest,state:recoveryState(db) };
        });
    } finally { db.close(); }
}

export function openEmptyGenesisReadiness({ file,binding,proof,assertCurrent }) {
    if(typeof assertCurrent!=='function') fail('genesis-readiness-fence-required');
    const db=openLiveCampaignDb({ file,mode:'open-live',binding });
    try { return liveTransaction(db,()=>{
        assertCurrent(); const state=recoveryState(db),manifest=readGenesisEvidence(db,binding.campaignId),{ digest:checksum,...body }=proof ?? {};
        if(!manifest || proof?.status!=='verified' || digest(body)!==checksum || proof.campaign!==binding.campaignId || proof.sourceGeneration!==binding.generation || proof.controlGeneration!==state.control[0].control_generation || proof.head!==null || state.head.sequence!==null || state.control.some(row=>row.stage!=='sqlite' || row.first_write)) fail('empty-genesis-recovery-proof-required');
        const sealed={ kind:'new-empty-genesis',preProof:proof,cutoverProof:proof },proofDigest=digest(sealed);
        const prior=db.prepare('SELECT * FROM generation_readiness WHERE campaign=? AND generation=?').get(binding.campaignId,binding.generation);
        if(state.storage.gate==='ready') {
            if(!prior || prior.proof_digest!==proofDigest || prior.nonce!==binding.nonce || prior.source_digest!==manifest.digest) fail('missing-generation-readiness-proof');
            return state;
        }
        if(state.storage.gate!=='recovery' || proof.semanticDigest!==state.semanticDigest || !/^[a-f0-9]{64}$/.test(proof.artifactDigest)) fail('stale-genesis-recovery-proof');
        db.prepare('INSERT INTO generation_readiness VALUES (?,?,?,?,?,?,?,?,?)').run(binding.campaignId,binding.generation,binding.nonce,state.control[0].control_generation,manifest.digest,proof.artifactDigest,proof.artifactDigest,canonical(sealed),proofDigest);
        new AuthorityRepository(db,binding.campaignId).openReadiness(proof); assertCurrent(); return recoveryState(db);
    }); } finally { db.close(); }
}

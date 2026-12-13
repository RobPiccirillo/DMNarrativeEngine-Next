import fs from 'node:fs';
import { openLiveCampaignDb,liveTransaction } from '../../db/liveCampaignDb.js';
import { importCanonicalSnapshot } from './importCanonicalSnapshot.js';
import { verifyCanonicalSnapshot } from './verifyCanonicalSnapshot.js';
import { CampaignRepository } from './CampaignRepository.js';
import { ShadowRepository } from './ShadowRepository.js';
import { AuthorityRepository } from './AuthorityRepository.js';
import { recoveryState } from './BackupRepository.js';
import { retainedLegacyLifecycleBinding } from './AdoptedLegacyJournalRepository.js';
import { canonical,digest,fail } from './value.js';

/** Owns a private candidate connection; never exports a gameplay handle. */
export function prepareShadowCandidate({ file,snapshot,incarnation,source }) {
    const exists=fs.existsSync(file),db=openLiveCampaignDb({ file,mode:exists?'inspect-readonly':'create-candidate' });
    try {
        const prepare=()=>{
        let imported;
        if(!exists) imported=liveTransaction(db,()=>{
            const result=importCanonicalSnapshot({ db,snapshot,incarnation });
            db.prepare('INSERT INTO candidate_initial_payload VALUES (?,?,?,?)').run(result.campaign,result.manifest,canonical(result.remainders),digest(result.remainders));
            return result;
        });
        const binding=new CampaignRepository(db).binding();
        if(binding.incarnation!==incarnation || binding.gate!=='candidate') fail('shadow-candidate-binding-conflict');
        const control=db.prepare('SELECT stage,first_write FROM domain_authority WHERE campaign=?').all(binding.campaignId);
        if(control.length!==6 || control.some(row=>row.stage!=='shadow' || row.first_write!==0)) fail('shadow-candidate-control-conflict');
        const payload=db.prepare('SELECT * FROM candidate_initial_payload WHERE campaign=?').get(binding.campaignId);
        const remainders=imported?.remainders ?? (payload?JSON.parse(payload.payload):null);
        // Recovery must use the exact remainder payload sealed alongside this
        // candidate. Re-extracting would allocate mappings a second time.
        if(!remainders || !payload || digest(remainders)!==payload.digest) fail('shadow-candidate-remainder-recovery-required');
        const verification=verifyCanonicalSnapshot({ db,snapshot,remainders });
        if(payload.manifest!==verification.manifest) fail('shadow-initial-payload-manifest-conflict');
        if(verification.status!=='verified') throw Object.assign(new Error('shadow-import-verification-failed'),{ findings:verification.findings });
        if(source && !exists) {
            const shadow=new ShadowRepository(db,binding.campaignId); shadow.observe(source,'initial-host-shadow-import');
            const compared=shadow.verify({ snapshot,remainders,source });
            if(!compared.ready) fail('shadow-initial-comparison-failed');
        }
        const mappings=db.prepare('SELECT source,source_version,locator,kind,canonical_id,compatibility_ref,decision FROM identity_adoptions WHERE campaign=? ORDER BY source,locator,kind').all(binding.campaignId);
        const fields=db.prepare('SELECT family,locator,fields FROM legacy_core_layout WHERE campaign=? ORDER BY family,locator').all(binding.campaignId).map(row=>({ ...row,fields:JSON.parse(row.fields) }));
        const decisions=db.prepare('SELECT id,evidence FROM adoption_decisions WHERE campaign=? ORDER BY id').all(binding.campaignId).map(row=>({ id:row.id,evidence:JSON.parse(row.evidence) }));
        return { binding:Object.fromEntries(['campaignId','adoptionDigest','incarnation','generation','nonce'].map(key=>[key,binding[key]])),remainders:JSON.parse(canonical(remainders)),verification,mappingReport:{ mappings,fields,decisions } };
        };
        return exists?prepare():liveTransaction(db,prepare);
    } finally { db.close(); }
}

/** Abort only the unpublished candidate owner. No fictional rows or source
 * files are copied; the original legacy owner has never been relinquished. */
export function abortShadowCandidate({ file,binding,controlGeneration,assertCurrent }) {
    if(typeof assertCurrent!=='function' || !Number.isSafeInteger(controlGeneration)) fail('shadow-abort-fence-required');
    const db=openLiveCampaignDb({ file,mode:'open-live',binding });
    try { return liveTransaction(db,()=>{
        assertCurrent(); const authority=new AuthorityRepository(db,binding.campaignId),rows=authority.rows();
        const latest=db.prepare('SELECT action,generation FROM core_transitions WHERE campaign=? ORDER BY generation DESC LIMIT 1').get(binding.campaignId);
        if(rows[0].control_generation===controlGeneration+1 && rows.every(row=>row.stage==='legacy' && !row.first_write) && latest?.action==='abort' && latest.generation===controlGeneration+1) return recoveryState(db);
        if(rows.some(row=>row.stage!=='shadow' || row.first_write || row.control_generation!==controlGeneration)) fail('shadow-abort-requires-unwritten-candidate');
        authority.transition('abort'); assertCurrent(); return recoveryState(db);
    }); } finally { db.close(); }
}

export function beginRetainedLegacyShadow({ file,binding,controlGeneration,assertCurrent,originalLegacy=false }) {
    if(typeof assertCurrent!=='function' || !Number.isSafeInteger(controlGeneration)) fail('retained-shadow-fence-required');
    const db=openLiveCampaignDb({ file,mode:'open-live',binding });
    try { return liveTransaction(db,()=>{
        assertCurrent(); const authority=new AuthorityRepository(db,binding.campaignId),rows=authority.rows();
        if(originalLegacy) {
            if(rows.some(row=>row.epoch!==1) || db.prepare('SELECT 1 FROM adopted_legacy_control WHERE campaign=?').get(binding.campaignId)) fail('original-legacy-shadow-control-conflict');
        } else if(!retainedLegacyLifecycleBinding(db,binding.campaignId)) fail('retained-legacy-source-anchor-required');
        const latest=db.prepare('SELECT action,generation FROM core_transitions WHERE campaign=? ORDER BY generation DESC LIMIT 1').get(binding.campaignId);
        if(rows[0].control_generation===controlGeneration+1 && rows.every(row=>row.stage==='shadow' && !row.first_write) && latest?.action==='begin-shadow' && latest.generation===controlGeneration+1) return recoveryState(db);
        const gate=new CampaignRepository(db).binding().gate;
        const aborted=gate==='candidate' && latest?.action==='abort' && latest.generation===controlGeneration;
        if(rows.some(row=>row.stage!=='legacy' || row.first_write || row.control_generation!==controlGeneration) || originalLegacy && !aborted || gate!=='ready' && !aborted) fail('retained-shadow-requires-ready-legacy-owner');
        authority.transition('begin-shadow'); db.prepare("UPDATE campaign_storage SET gate='candidate' WHERE campaign=?").run(binding.campaignId);
        assertCurrent(); return recoveryState(db);
    }); } finally { db.close(); }
}

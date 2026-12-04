import { transitionAuthority } from '@narrative/engine/contracts/authorityTransition';
import { assertCoreCoherence } from '../../db/liveCampaignDb.js';
import { CampaignRepository } from './CampaignRepository.js';
import { CORE_DOMAINS,CORE_OWNERS,canonical,fail } from './value.js';

export class AuthorityRepository {
    constructor(db,campaign) { this.db=db; this.campaign=campaign; }
    rows() { assertCoreCoherence(this.db); const rows=this.db.prepare('SELECT * FROM domain_authority WHERE campaign=? ORDER BY domain').all(this.campaign); if (rows.length!==6) fail('missing-core-control'); return rows; }
    view(domain) {
        const row=this.rows().find(row=>row.domain===domain);
        if (!row) return undefined;
        const gate=this.db.prepare('SELECT gate FROM campaign_storage WHERE campaign=?').get(this.campaign)?.gate;
        return { owner:row.owner,formatEpoch:row.epoch,writable:gate==='ready',stage:row.stage };
    }
    state(row) {
        const latest=this.db.prepare('SELECT * FROM core_transitions WHERE campaign=? ORDER BY generation DESC LIMIT 1').get(this.campaign);
        const verification=latest?.verification_id?{ type:'canonical',kind:'evidence',id:latest.verification_id }:null;
        const base={ domainId:row.domain,legacyOwner:'legacy-runtime',formatEpoch:row.epoch,firstNewOwnerWrite:Boolean(row.first_write),stage:row.stage };
        return row.stage==='legacy'?base:row.stage==='shadow'?{ ...base,newOwner:CORE_OWNERS[row.domain],verification,cutoverPrepared:this.db.prepare('SELECT gate FROM campaign_storage WHERE campaign=?').get(this.campaign).gate==='frozen' }:{ ...base,newOwner:CORE_OWNERS[row.domain],verification };
    }
    transition(type,{ sourceDigest,proofDigest=null,nextEpoch }={}) {
        if (!this.db.inTransaction) fail('control-requires-transaction');
        const rows=this.rows(),generation=rows[0].control_generation+1;
        const previous=this.db.prepare('SELECT * FROM core_transitions WHERE campaign=? ORDER BY generation DESC LIMIT 1').get(this.campaign);
        let verificationId=previous?.verification_id ?? null;
        if (type==='verify') {
            if (!proofDigest) fail('verification-required');
            verificationId=new CampaignRepository(this.db).allocate('evidence',this.campaign);
            this.db.prepare('INSERT INTO provenance VALUES (?,?,?,?,?,?)').run(this.campaign,verificationId,null,'migration','host.authority-verification',canonical({ proofDigest,sourceDigest:sourceDigest ?? previous?.source_digest ?? null }));
        }
        for (const row of rows) {
            const state=this.state(row);
            let next=state;
            const apply=operation=>{ const result=transitionAuthority(next,row.domain,{ ...operation,expectedOwner:row.owner,expectedFormatEpoch:row.epoch }); if (result.status!=='transitioned') fail(result.reason); next=result.state; };
            if (type==='verify') apply({ type:'verify',verification:{ type:'canonical',kind:'evidence',id:verificationId } });
            else if(type==='begin-shadow') apply({ type,newOwner:CORE_OWNERS[row.domain] });
            else if (type==='commit-cutover' || type==='rollback') apply({ type,nextFormatEpoch:nextEpoch });
            else apply({ type });
            this.db.prepare('UPDATE domain_authority SET stage=?,owner=?,epoch=?,control_generation=? WHERE campaign=? AND domain=?').run(next.stage,['sqlite','retired'].includes(next.stage)?CORE_OWNERS[row.domain]:'legacy-runtime',next.formatEpoch,generation,this.campaign,row.domain);
        }
        this.db.prepare('INSERT INTO core_transitions VALUES (?,?,?,?,?,?)').run(this.campaign,generation,type,sourceDigest ?? previous?.source_digest ?? '',proofDigest ?? previous?.proof_digest ?? null,verificationId);
        if (type==='prepare-cutover') this.db.prepare("UPDATE campaign_storage SET gate='frozen' WHERE campaign=?").run(this.campaign);
        if (type==='commit-cutover') this.db.prepare("UPDATE campaign_storage SET gate='recovery' WHERE campaign=?").run(this.campaign);
        if (type==='abort' || type==='rollback') this.db.prepare("UPDATE campaign_storage SET gate='candidate' WHERE campaign=?").run(this.campaign);
        assertCoreCoherence(this.db);
    }
    latch(commandId,sequence=null) {
        if (!this.db.inTransaction || this.rows().some(row=>row.stage!=='sqlite' && row.stage!=='retired')) fail('invalid-latch-stage');
        this.db.prepare('UPDATE domain_authority SET first_write=1,first_command=?,first_commit=? WHERE campaign=? AND first_write=0').run(commandId,sequence,this.campaign);
        assertCoreCoherence(this.db);
    }
    openReadiness(proof) {
        if (!this.db.inTransaction || !proof || proof.status!=='verified' || !proof.artifactDigest || this.rows().some(row=>!['sqlite','retired'].includes(row.stage))) fail('recovery-proof-required');
        const transition=this.db.prepare('SELECT * FROM core_transitions WHERE campaign=? ORDER BY generation DESC LIMIT 1').get(this.campaign);
        if (proof.controlGeneration!==transition.generation || proof.head!==this.db.prepare('SELECT sequence FROM canonical_head WHERE campaign=?').get(this.campaign).sequence) fail('stale-recovery-proof');
        this.db.prepare("UPDATE campaign_storage SET gate='ready' WHERE campaign=?").run(this.campaign);
    }
    coreDomains() { return CORE_DOMAINS; }
}

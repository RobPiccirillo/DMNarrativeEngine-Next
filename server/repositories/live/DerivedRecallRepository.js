import { liveTransaction } from '../../db/liveCampaignDb.js';
import { CampaignRepository } from './CampaignRepository.js';
import { canonical,fail } from './value.js';

/** Optional operational receipts; vectors never enter canonical repositories. */
export class DerivedRecallRepository {
    constructor(db,campaign,{ guardWrite=()=>{} }={}) { this.db=db; this.campaign=campaign; this.guardWrite=guardWrite; }
    binding() { const value=new CampaignRepository(this.db).binding(); return Object.fromEntries(['campaignId','incarnation','generation','nonce'].map(key=>[key,value[key]])); }
    load(key) {
        const row=this.db.prepare("SELECT p.inputs,p.command_id,o.result FROM acceptance_preparations p JOIN command_outcomes o ON o.campaign=p.campaign AND o.command_id=p.command_id AND o.domain='narrative-evidence' WHERE p.campaign=? AND p.operation_key=? AND p.disposition='current' AND p.status IN('committed','acknowledged')").get(this.campaign,key);
        return row?{ ...row,inputs:JSON.parse(row.inputs),outcome:JSON.parse(row.result) }:null;
    }
    current(key,source) {
        const row=this.load(key);
        if(!row || row.command_id!==source.commandId || canonical(source.storage)!==canonical(this.binding()) || row.outcome.hash!==source.hash || row.outcome.revisionId!==source.revisionId) return false;
        const turn=this.db.prepare('SELECT t.current_revision,t.tombstone,r.hash FROM turns t JOIN turn_revisions r ON r.campaign=t.campaign AND r.id=t.current_revision WHERE t.campaign=? AND t.id=?').get(this.campaign,row.outcome.turnId);
        return Boolean(turn && !turn.tombstone && turn.current_revision===row.outcome.narrativeRevisionId && turn.hash===source.hash);
    }
    claim(key) {
        return liveTransaction(this.db,()=>{
            this.guardWrite();
            const row=this.load(key); if(!row || row.inputs.format!=='sql-acceptance-envelope-v1' || row.inputs.derivedRecallStatus) return null;
            const entry=row.inputs.frozen.preparation?.preview?.entry; if(!entry) return null;
            const profile=this.db.prepare('WITH RECURSIVE lineage(id,parent,attempt,depth) AS (SELECT id,parent,attempt,0 FROM draft_revisions WHERE campaign=? AND id=? UNION ALL SELECT r.id,r.parent,r.attempt,l.depth+1 FROM draft_revisions r JOIN lineage l ON r.id=l.parent WHERE r.campaign=? AND l.depth<1000) SELECT a.profile_id AS profile FROM lineage l JOIN draft_attempts a ON a.campaign=? AND a.id=l.attempt ORDER BY l.depth LIMIT 1').get(this.campaign,row.outcome.revisionId,this.campaign,this.campaign)?.profile;
            const source={ entry,commandId:row.command_id,revisionId:row.outcome.revisionId,hash:row.outcome.hash,storage:this.binding() };
            row.inputs.derivedRecallStatus=profile==='constrained-local-v1'?'suppressed-by-profile':this.current(key,source)?'dispatched':'superseded';
            this.db.prepare('UPDATE acceptance_preparations SET inputs=? WHERE campaign=? AND operation_key=?').run(canonical(row.inputs),this.campaign,key);
            return row.inputs.derivedRecallStatus==='dispatched'?source:null;
        });
    }
    record(key,source,status) {
        if(!['produced','superseded','incomplete'].includes(status)) fail('invalid-derived-recall-status');
        return liveTransaction(this.db,()=>{
            this.guardWrite();
            const row=this.load(key);
            if(!row || canonical(source.storage)!==canonical(this.binding()) || row.command_id!==source.commandId || row.inputs.derivedRecallStatus!=='dispatched') return false;
            row.inputs.derivedRecallStatus=status;
            this.db.prepare('UPDATE acceptance_preparations SET inputs=? WHERE campaign=? AND operation_key=?').run(canonical(row.inputs),this.campaign,key);
            return true;
        });
    }
}

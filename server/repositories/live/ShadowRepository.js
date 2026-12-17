import { ShadowRefreshRepository } from './ShadowRefreshRepository.js';
import { liveTransaction } from '../../db/liveCampaignDb.js';
import { canonical,fail,digest } from './value.js';
import { assertShadowLifecycleWitness } from '../../services/canonicalAdoption/shadowWitness.js';
import { sealedSources } from '../../services/canonicalAdoption/source.js';
import { verifyCanonicalSnapshot } from './verifyCanonicalSnapshot.js';
import { assertSafeLegacyOperation,closedLegacyOperationDigest } from '../../services/canonicalAdoption/legacyOperationFacts.js';
import { ShadowMaintenanceRepository } from './ShadowMaintenanceRepository.js';

/** Operational backlog only; observations never select gameplay ownership. */
export class ShadowRepository {
    constructor(db,campaign) { this.db=db; this.campaign=campaign; }
    assertCandidate() {
        const rows=this.db.prepare('SELECT stage FROM domain_authority WHERE campaign=?').all(this.campaign);
        if(rows.length!==6 || rows.some(row=>row.stage!=='shadow')) fail('shadow-observation-not-candidate');
    }
    current() { return this.db.prepare('SELECT * FROM shadow_observations WHERE campaign=? ORDER BY ordinal DESC LIMIT 1').get(this.campaign) ?? null; }
    coreDigest() {
        // Readiness binds the complete canonical projection, including its audit and
        // required-work closure. Operational shadow observations are excluded: adding
        // a verification must not invalidate that verification's own digest.
        const tables=['campaigns','campaign_storage','legacy_owner_anchors','legacy_replay_envelopes','domain_authority','canonical_head','identity_adoptions','adoption_decisions','adoption_sources','commits','turns','turn_revisions','turn_revision_lineage','accepted_message_links','working_message_links','draft_sets','draft_attempts','draft_revisions','draft_selection','draft_transitions','entities','entity_control','entity_aliases','presence','health_resources','conditions','items','item_ownership','command_outcomes','command_fences','command_aliases','acceptance_preparations','legacy_effect_batches','legacy_effect_steps','legacy_history_receipts','legacy_core_layout','turn_scene_aliases','runtime_aliases','shadow_identity_bindings','shadow_collection_holders','shadow_refreshes','provenance','change_sets','change_set_records','dirty_artifacts','fts_sources','narrative_maintenance'];
        tables.push('narrator_authority','narrator_profiles','narrator_directions','narrator_scope_state','narrator_turn_bindings');
        const rows=Object.fromEntries(tables.map(table=>[table,this.db.prepare(`SELECT * FROM ${table} WHERE ${table==='campaigns'?'id':'campaign'}=?`).all(this.campaign).map(canonical).sort()]));
        rows.canonical_fts=this.db.prepare('SELECT campaign,revision,text FROM canonical_fts WHERE campaign=?').all(this.campaign).map(canonical).sort();
        return digest(rows);
    }
    observe(source,notificationKey) {
        return liveTransaction(this.db,()=>{
            this.assertCandidate();
            if(!source || typeof source.fingerprint!=='string' || !Array.isArray(source.inventory) || !Array.isArray(source.operations) || typeof notificationKey!=='string' || !notificationKey) fail('invalid-shadow-observation');
            const previous=this.current();
            if(previous?.fingerprint===source.fingerprint && previous.source_head===source.head) return this.status(source);
            const key=digest([notificationKey,source.fingerprint,source.head,previous?.ordinal ?? 0]);
            const observation=this.db.prepare('INSERT INTO shadow_observations(campaign,fingerprint,source_head,inventory,recorded_operations,notification_key,previous_fingerprint) VALUES (?,?,?,?,?,?,?)').run(this.campaign,source.fingerprint,source.head,canonical(source.inventory),canonical(source.operations),key,previous?.fingerprint ?? null).lastInsertRowid;
            const facts=source.operationFacts ?? [],keys=new Set(),stored=this.db.prepare('SELECT operation_key,closed_digest,ordinal FROM shadow_operations WHERE campaign=?').all(this.campaign),byKey=new Map(stored.map(row=>[row.operation_key,row])); let divergent=false;
            if(!Array.isArray(facts) || source.operations.length && !source.operationFacts) fail('missing-closed-shadow-operation-facts');
            facts.forEach((operation,index)=>{
                assertSafeLegacyOperation(operation.record);
                if(operation.closedDigest!==closedLegacyOperationDigest(operation.record) || keys.has(operation.key)) fail('invalid-closed-shadow-operation-facts');
                assertShadowLifecycleWitness(operation,source.inventory);
                keys.add(operation.key);
                const old=byKey.get(operation.key);
                if(old) {
                    if(old.closed_digest!==operation.closedDigest || old.ordinal!==index+1) { divergent=true; this.db.prepare("UPDATE shadow_operations SET status='divergent' WHERE campaign=? AND operation_key=?").run(this.campaign,operation.key); }
                } else this.db.prepare("INSERT INTO shadow_operations(campaign,operation_key,ordinal,kind,before_head,after_head,source_version,closed_digest,record,observation,status,projected_commit,source_witness,witness_digest) VALUES (?,?,?,?,?,?,?,?,?,?,'captured',NULL,?,?)").run(this.campaign,operation.key,index+1,operation.kind,operation.beforeHead,operation.afterHead,operation.sourceVersion,operation.closedDigest,JSON.stringify(operation.record),observation,operation.witness?JSON.stringify(operation.witness):null,operation.witnessDigest ?? null);
            });
            for(const old of stored) if(!keys.has(old.operation_key)) { divergent=true; this.db.prepare("UPDATE shadow_operations SET status='divergent' WHERE campaign=? AND operation_key=?").run(this.campaign,old.operation_key); }
            this.db.prepare('INSERT INTO shadow_backlog(campaign,operation_key,source_digest,status,error_code) VALUES (?,?,?,?,?)').run(this.campaign,key,source.fingerprint,divergent?'divergent':'dirty',divergent?'closed-shadow-operation-evidence-conflict':notificationKey==='independent-source-check'?'notification-gap-or-source-drift':'typed-reimport-and-compare-required');
            return this.status(source);
        });
    }
    failure(code) {
        return liveTransaction(this.db,()=>{
            this.assertCandidate();
            const key='failure:'+digest([code,this.current()?.ordinal ?? 0]);
            this.db.prepare("INSERT INTO shadow_backlog(campaign,operation_key,source_digest,status,error_code) VALUES (?,?,?,'dirty',?) ON CONFLICT(campaign,operation_key) DO UPDATE SET status='dirty',error_code=excluded.error_code").run(this.campaign,key,this.current()?.fingerprint ?? 'unobserved',code);
        });
    }
    pendingOperations({ after=0,limit=50 }={}) {
        this.assertCandidate();
        if(!Number.isSafeInteger(after) || after<0 || !Number.isSafeInteger(limit) || limit<1 || limit>200) fail('invalid-shadow-operation-page');
        return this.db.prepare("SELECT operation_key,ordinal,kind,before_head,after_head,closed_digest,record FROM shadow_operations WHERE campaign=? AND status='captured' AND ordinal>? ORDER BY ordinal LIMIT ?").all(this.campaign,after,limit).map(row=>({ ...row,record:JSON.parse(row.record) }));
    }
    refresh(options) { return new ShadowRefreshRepository(this.db,this.campaign).refresh(options); }
    projectNext(options) { return new ShadowMaintenanceRepository(this.db,this.campaign,options).projectNext(); }
    verify({ snapshot,remainders,source,baselineSnapshot,remainderByteDigest }) {
        return liveTransaction(this.db,()=>{
            this.assertCandidate();
            if(remainderByteDigest!==undefined && !/^[a-f0-9]{64}$/.test(remainderByteDigest)) fail('invalid-shadow-remainder-digest');
            if(this.db.prepare("SELECT 1 FROM shadow_operations WHERE campaign=? AND status='divergent' LIMIT 1").get(this.campaign)) fail('closed-shadow-operation-evidence-conflict');
            if(this.db.prepare("SELECT 1 FROM legacy_effect_batches WHERE campaign=? AND status<>'completed' LIMIT 1").get(this.campaign)) fail('shadow-remainder-recovery-required');
            const input=sealedSources(snapshot),fingerprint=digest([input.manifest.sources,input.manifest.objects]),current=this.current();
            if(!current || fingerprint!==source.fingerprint || current.fingerprint!==fingerprint || current.source_head!==source.head) fail('shadow-comparison-source-mismatch');
            const verification=verifyCanonicalSnapshot({ db:this.db,snapshot,remainders,baselineSnapshot });
            this.db.prepare('UPDATE shadow_backlog SET status=?,error_code=? WHERE campaign=?').run(verification.status==='verified'?'verified':'divergent',verification.status==='verified'?null:'independent-canonical-comparison-failed',this.campaign);
            if(verification.status==='verified') this.db.prepare('INSERT INTO shadow_verifications(campaign,observation,core_digest,proof_digest,remainder_digest,source_seal) VALUES (?,?,?,?,?,?)').run(this.campaign,current.ordinal,this.coreDigest(),digest(verification),remainderByteDigest ?? (remainders?digest(remainders):null),canonical({ manifest:input.manifest,head:source.head }));
            if(verification.status==='verified') this.db.prepare("UPDATE shadow_operations SET status='compared' WHERE campaign=? AND status IN('captured','projected')").run(this.campaign);
            return { ...this.status(source),verification };
        });
    }
    status(source,{ currentRemainderDigest }={}) {
        const current=this.current(),pending=this.db.prepare("SELECT count(*) n FROM shadow_backlog WHERE campaign=? AND status<>'verified'").get(this.campaign).n;
        const proof=this.db.prepare('SELECT * FROM shadow_verifications WHERE campaign=? ORDER BY ordinal DESC LIMIT 1').get(this.campaign);
        const operations=this.db.prepare("SELECT count(*) captured,sum(status='divergent') divergent,sum(status IN('captured','projected')) uncompared FROM shadow_operations WHERE campaign=?").get(this.campaign);
        const remainderCurrent=Boolean(!proof || proof.observation!==current?.ordinal || !currentRemainderDigest || proof.remainder_digest && proof.remainder_digest===currentRemainderDigest());
        return { ready:Boolean(proof?.source_seal && remainderCurrent && current && source && current.fingerprint===source.fingerprint && current.source_head===source.head && pending===0 && !operations.divergent && !operations.uncompared && proof?.observation===current.ordinal && proof.core_digest===this.coreDigest()),remainderCurrent,fingerprint:current?.fingerprint ?? null,head:current?.source_head ?? null,version:current?.ordinal ?? 0,pending,operations:{ captured:operations.captured,divergent:operations.divergent ?? 0,uncompared:operations.uncompared ?? 0 },proof:proof?.proof_digest ?? null };
    }
}

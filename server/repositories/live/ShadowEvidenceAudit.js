import { closedLegacyOperationDigest } from '../../services/canonicalAdoption/legacyOperationFacts.js';
import { assertShadowLifecycleWitness } from '../../services/canonicalAdoption/shadowWitness.js';

/** Independent evidence checks. Capturing a digest cannot bless malformed
 * witnesses, unmaterialized aliases or identities from another operation. */
export function auditShadowEvidence({ db,campaign,add }) {
    const rows=db.prepare('SELECT o.*,v.inventory FROM shadow_operations o JOIN shadow_observations v ON v.ordinal=o.observation WHERE o.campaign=? ORDER BY o.ordinal').all(campaign);
    const byOperation=new Map(rows.map(row=>[row.operation_key,row]));
    for(const row of rows) {
        try {
            const record=JSON.parse(row.record);
            if(closedLegacyOperationDigest(record)!==row.closed_digest) throw new Error('closed-fact-digest');
            assertShadowLifecycleWitness({ kind:row.kind,record,witness:row.source_witness?JSON.parse(row.source_witness):null,witnessDigest:row.witness_digest },JSON.parse(row.inventory));
        } catch { add('shadow-operation-evidence-mismatch',row.operation_key); }
    }
    for(const binding of db.prepare('SELECT * FROM shadow_identity_bindings WHERE campaign=?').all(campaign)) {
        const operation=byOperation.get(binding.operation_key);
        if(!operation || operation.projected_commit===null || !['projected','compared'].includes(operation.status) || binding.source_version!==operation.source_version || !operation.source_witness) { add('shadow-binding-without-projection',binding.compatibility_ref); continue; }
        try {
            const witness=JSON.parse(operation.source_witness),set=witness.set,reference=binding.compatibility_ref;
            const allowed={ draft:[set.id],turn:[set.turnReference],revision:set.revisions.map(row=>row.id),'generation-attempt':set.attempts.map(row=>row.id),'model-call':set.attempts.map(row=>row.callReference),message:witness.messages.map(row=>row.value.id) };
            if(!allowed[binding.kind]?.includes(reference)) { add('shadow-binding-source-conflict',reference); continue; }
            const lookup={ draft:['draft_sets','id'],turn:['turns','id'],revision:['draft_revisions','id'],'generation-attempt':['draft_attempts','id'],'model-call':['draft_attempts','call_reference'],message:['accepted_message_links','id'] }[binding.kind];
            if(!lookup || !db.prepare(`SELECT 1 FROM ${lookup[0]} WHERE campaign=? AND ${lookup[1]}=?`).get(campaign,binding.canonical_id)) add('shadow-binding-target-missing',reference);
            const draft=db.prepare("SELECT canonical_id FROM shadow_identity_bindings WHERE campaign=? AND operation_key=? AND kind='draft' AND compatibility_ref=?").get(campaign,operation.operation_key,set.id)?.canonical_id;
            const linked=binding.kind==='draft'?binding.canonical_id===draft:binding.kind==='turn'?Boolean(db.prepare('SELECT 1 FROM draft_sets WHERE campaign=? AND id=? AND turn_id=?').get(campaign,draft,binding.canonical_id)):['revision','generation-attempt'].includes(binding.kind)?Boolean(db.prepare(`SELECT 1 FROM ${lookup[0]} WHERE campaign=? AND id=? AND draft=?`).get(campaign,binding.canonical_id,draft)):binding.kind==='model-call'?Boolean(db.prepare('SELECT 1 FROM draft_attempts WHERE campaign=? AND draft=? AND call_reference=?').get(campaign,draft,binding.canonical_id)):Boolean(db.prepare('SELECT 1 FROM accepted_message_links m JOIN draft_sets d ON d.campaign=m.campaign AND d.turn_id=m.turn_id WHERE m.campaign=? AND d.id=? AND m.id=? AND m.legacy_id=?').get(campaign,draft,binding.canonical_id,reference));
            if(!linked) add('shadow-binding-lifecycle-conflict',reference);
        } catch { add('shadow-binding-evidence-mismatch',binding.compatibility_ref); }
    }
    for(const binding of db.prepare('SELECT * FROM shadow_collection_holders WHERE campaign=?').all(campaign)) {
        const operation=byOperation.get(binding.operation_key),witness=operation?.source_witness?JSON.parse(operation.source_witness):null;
        const change=db.prepare("SELECT 1 FROM change_sets s JOIN change_set_records r ON r.campaign=s.campaign AND r.change_set=s.id WHERE s.campaign=? AND s.commit_sequence=? AND r.domain='identity-control' AND r.record_id=?").get(campaign,operation?.projected_commit ?? null,binding.container_id);
        if(!operation?.projected_commit || !['projected','compared'].includes(operation.status) || witness?.stateSource?.path!==binding.source_path || witness?.stateSource?.version!==binding.source_version || !change) add('shadow-collection-holder-binding-mismatch',binding.source_locator);
    }
}

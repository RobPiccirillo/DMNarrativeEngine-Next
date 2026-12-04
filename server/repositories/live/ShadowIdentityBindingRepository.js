import { validateCanonicalDraftSet } from '@narrative/engine/contracts/canonicalDraftLifecycle';
import { CampaignRepository } from './CampaignRepository.js';
import { canonical,fail } from './value.js';

/** Source references remain aliases. Only SQLite allocates canonical children. */
export class ShadowIdentityBindingRepository {
    constructor(db,campaign,operation) { this.db=db; this.campaign=campaign; this.operation=operation; this.allocator=new CampaignRepository(db); }
    bind(kind,reference,locator) {
        if(!this.db.inTransaction) fail('shadow-binding-requires-transaction');
        if(this.db.prepare("SELECT count(*) n FROM domain_authority WHERE campaign=? AND stage='shadow' AND first_write=0").get(this.campaign).n!==6 || this.db.prepare('SELECT gate FROM campaign_storage WHERE campaign=?').get(this.campaign)?.gate!=='candidate') fail('shadow-binding-not-candidate');
        if(typeof reference!=='string' || !reference || typeof locator!=='string' || !locator) fail('invalid-shadow-binding');
        const operation=this.db.prepare("SELECT source_version FROM shadow_operations WHERE campaign=? AND operation_key=? AND kind='acceptance' AND status='captured'").get(this.campaign,this.operation);
        if(!operation) fail('shadow-binding-operation-required');
        const ids=this.db.prepare('SELECT canonical_id FROM identity_adoptions WHERE campaign=? AND kind=? AND compatibility_ref=? UNION SELECT canonical_id FROM shadow_identity_bindings WHERE campaign=? AND kind=? AND compatibility_ref=? LIMIT 2').all(this.campaign,kind,reference,this.campaign,kind,reference);
        if(ids.length>1) fail('ambiguous-shadow-identity');
        if(ids.length) return ids[0].canonical_id;
        const id=this.allocator.allocate(kind,this.campaign);
        this.db.prepare('INSERT INTO shadow_identity_bindings VALUES (?,?,?,?,?,?,?)').run(this.campaign,kind,reference,id,this.operation,operation.source_version,locator);
        return id;
    }
    draft(set) {
        const row=this.db.prepare('SELECT source_witness FROM shadow_operations WHERE campaign=? AND operation_key=?').get(this.campaign,this.operation);
        if(!row?.source_witness || canonical(JSON.parse(row.source_witness).set)!==canonical(set)) fail('shadow-binding-witness-conflict');
        const bind=(kind,reference)=>this.bind(kind,reference,'drafts:'+set.id+'/'+kind+'/'+reference),id=bind('draft',set.id),turn=bind('turn',set.turnReference);
        const attempts=new Map(set.attempts.map(row=>[row.id,bind('generation-attempt',row.id)])),revisions=new Map(set.revisions.map(row=>[row.id,bind('revision',row.id)]));
        const mapped={ ...set,campaignId:this.campaign,id,turnReference:turn,
            attempts:set.attempts.map(row=>({ ...row,id:attempts.get(row.id),setId:id,callReference:bind('model-call',row.callReference),...(row.sourceAttemptId?{ sourceAttemptId:attempts.get(row.sourceAttemptId) ?? fail('unbound-shadow-attempt') }:{}),...(row.sourceRevisionId?{ sourceRevisionId:revisions.get(row.sourceRevisionId) ?? fail('unbound-shadow-revision') }:{}) })),
            revisions:set.revisions.map(row=>({ ...row,id:revisions.get(row.id),setId:id,...(row.attemptId?{ attemptId:attempts.get(row.attemptId) ?? fail('unbound-shadow-attempt') }:{}),...(row.parentRevisionId?{ parentRevisionId:revisions.get(row.parentRevisionId) ?? fail('unbound-shadow-revision') }:{}),...(row.metadata?{ metadata:{ ...row.metadata,revisionId:revisions.get(row.id) } }:{}) })),
            revisionOrder:set.revisionOrder.map(reference=>revisions.get(reference) ?? fail('unbound-shadow-revision')),
            ...(set.selectedRevisionId?{ selectedRevisionId:revisions.get(set.selectedRevisionId) ?? fail('unbound-shadow-revision') }:{}),...(set.displayedRevisionId?{ displayedRevisionId:revisions.get(set.displayedRevisionId) ?? fail('unbound-shadow-revision') }:{}) };
        delete mapped.campaignInstance;
        validateCanonicalDraftSet(mapped); return mapped;
    }
}

import { validateCanonicalDraftSet } from '@narrative/engine/contracts/canonicalDraftLifecycle';
import { fail,canonical } from './value.js';

export class DraftRepository {
    constructor(db,campaign) { this.db=db; this.campaign=campaign; }
    visible({ setId,attemptId,text,expectedVersion }) {
        const loaded=this.load(setId),attempt=loaded.set.attempts.find(row=>row.id===attemptId);
        if(loaded.version!==expectedVersion || !attempt || attempt.status!=='streaming' || typeof text!=='string') fail('visible-draft-version-conflict');
        this.db.prepare('UPDATE draft_attempts SET visible_abort_text=? WHERE campaign=? AND id=? AND draft=?').run(text,this.campaign,attemptId,setId);
        return { id:setId,token:loaded.version };
    }
    load(id) {
        const row=this.db.prepare('SELECT * FROM draft_sets WHERE campaign=? AND id=?').get(this.campaign,id);
        if (!row) fail('missing-canonical-draft');
        const selection=this.db.prepare('SELECT * FROM draft_selection WHERE campaign=? AND draft=?').get(this.campaign,id) ?? fail('missing-canonical-selection');
        const attempts=this.db.prepare('SELECT * FROM draft_attempts WHERE campaign=? AND draft=? ORDER BY ordinal').all(this.campaign,id).map(a=>({ id:a.id,setId:id,kind:a.kind,status:a.status,callReference:a.call_reference,profileId:a.profile_id,...(a.model_alias!==null?{ modelAlias:a.model_alias }:{}),...(a.source_revision?{ sourceRevisionId:a.source_revision }:{}),...(a.source_attempt?{ sourceAttemptId:a.source_attempt }:{}),...(a.generation_position?{ generationPosition:a.generation_position }:{}) }));
        const revisions=this.db.prepare('SELECT * FROM draft_revisions WHERE campaign=? AND draft=? ORDER BY ordinal').all(this.campaign,id).map(r=>({ id:r.id,setId:id,text:r.text,hash:r.hash,reason:r.kind,provenance:r.provenance_kind,...(r.attempt?{ attemptId:r.attempt }:{}),...(r.parent?{ parentRevisionId:r.parent }:{}),...(r.generation_position?{ generationPosition:r.generation_position }:{}),...(r.metadata_version?{ metadata:{ revisionId:r.id,hash:r.hash,version:r.metadata_version,...(r.scene_stakes?{ sceneStakes:r.scene_stakes }:{}),...(r.tag_present===null?{}:{ tagPresent:Boolean(r.tag_present) }) } }:{}) }));
        const set={ campaignId:this.campaign,id,turnReference:row.turn_id,sourceMessageId:row.source_message,assistantMessageId:row.assistant_message,archivedUserText:row.source_action,expectedHead:row.expected_head,state:row.state,selectionVersion:selection.selection_version,attempts,revisions,revisionOrder:revisions.map(r=>r.id),...(row.conflict!==null?{ conflict:row.conflict }:{}),...(selection.selected?{ selectedRevisionId:selection.selected }:{}),...(selection.displayed?{ displayedRevisionId:selection.displayed }:{}) };
        validateCanonicalDraftSet(set);
        return { set,version:`draft-v1:${id}:${row.version}` };
    }
    insert(set) {
        if (!this.db.inTransaction) fail('draft-requires-transaction');
        validateCanonicalDraftSet(set);
        if (set.campaignId!==this.campaign) fail('draft-campaign-conflict');
        this.db.prepare('INSERT INTO draft_sets(campaign,id,turn_id,source_message,assistant_message,source_action,expected_head,state,active,conflict) VALUES (?,?,?,?,?,?,?,?,?,?)').run(this.campaign,set.id,set.turnReference,set.sourceMessageId,set.assistantMessageId,set.archivedUserText,set.expectedHead,set.state,Number(!['accepted','acknowledged','closed','discarded'].includes(set.state)),set.conflict ?? null);
        this.appendRows(set,0,0);
        this.db.prepare('INSERT INTO draft_selection VALUES (?,?,?,?,?)').run(this.campaign,set.id,set.selectedRevisionId ?? null,set.displayedRevisionId ?? null,set.selectionVersion);
        return this.load(set.id);
    }
    appendRows(set,attemptCount,revisionCount) {
        set.attempts.slice(attemptCount).forEach((a,index)=>this.db.prepare('INSERT INTO draft_attempts(campaign,id,draft,ordinal,kind,status,source_revision,source_attempt,generation_position,profile_id,call_reference,model_alias) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(this.campaign,a.id,set.id,index+attemptCount,a.kind,a.status,a.sourceRevisionId ?? null,a.sourceAttemptId ?? null,a.generationPosition ?? null,a.profileId,a.callReference,a.modelAlias ?? null));
        set.revisions.slice(revisionCount).forEach((r,index)=>this.db.prepare('INSERT INTO draft_revisions(campaign,id,draft,attempt,ordinal,text,hash,parent,kind,generation_position,metadata_version,scene_stakes,tag_present,provenance_kind) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(this.campaign,r.id,set.id,r.attemptId ?? null,index+revisionCount,r.text,r.hash,r.parentRevisionId ?? null,r.reason,r.generationPosition ?? null,r.metadata?.version ?? null,r.metadata?.sceneStakes ?? null,r.metadata?.tagPresent===undefined?null:Number(r.metadata.tagPresent),r.provenance));
    }
    update(set,expectedVersion) {
        if (!this.db.inTransaction) fail('draft-requires-transaction');
        validateCanonicalDraftSet(set);
        const loaded=this.load(set.id),before=loaded.set;
        if (expectedVersion!==loaded.version) fail('draft-version-conflict');
        for (const key of ['campaignId','id','turnReference','sourceMessageId','assistantMessageId','archivedUserText','expectedHead']) if (set[key]!==before[key]) fail('immutable-draft-source-conflict');
        if (set.selectionVersion===before.selectionVersion) fail('selection-version-reused');
        if (!['draft','streaming','ready'].includes(before.state)) fail('draft-not-editable');
        if (set.revisions.length<before.revisions.length || set.attempts.length<before.attempts.length) fail('draft-history-removal');
        for (let index=0;index<before.revisions.length;index++) if (canonical(before.revisions[index])!==canonical(set.revisions[index])) fail('immutable-revision-conflict');
        for (let index=0;index<before.attempts.length;index++) {
            const { status,...fields }=before.attempts[index],next=set.attempts[index],{ status:nextStatus,...nextFields }=next;
            if (canonical(fields)!==canonical(nextFields) || status!=='streaming' && status!==nextStatus) fail('immutable-attempt-conflict');
            this.db.prepare('UPDATE draft_attempts SET status=? WHERE campaign=? AND id=?').run(nextStatus,this.campaign,next.id);
        }
        this.appendRows(set,before.attempts.length,before.revisions.length);
        this.db.prepare('UPDATE draft_sets SET state=?,active=?,version=version+1,conflict=? WHERE campaign=? AND id=?').run(set.state,Number(!['accepted','acknowledged','closed','discarded'].includes(set.state)),set.conflict ?? null,this.campaign,set.id);
        this.db.prepare('UPDATE draft_selection SET selected=?,displayed=?,selection_version=? WHERE campaign=? AND draft=?').run(set.selectedRevisionId ?? null,set.displayedRevisionId ?? null,set.selectionVersion,this.campaign,set.id);
        return this.load(set.id);
    }
}

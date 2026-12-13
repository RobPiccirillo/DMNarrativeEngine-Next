import { fail, storyHash } from './value.js';

export class CanonicalRepository {
    constructor(db,campaign,allocator) { this.db=db; this.campaign=campaign; this.allocator=allocator; }
    head() { const row=this.db.prepare('SELECT sequence,version FROM canonical_head WHERE campaign=?').get(this.campaign) ?? fail('missing-canonical-head'); return { ...row, token:`head-v1:${row.sequence ?? 0}` }; }
    status() {
        const row=this.db.prepare('SELECT scene_high_water FROM campaign_storage WHERE campaign=?').get(this.campaign),count=this.db.prepare('SELECT count(*) n FROM turns WHERE campaign=? AND tombstone=0').get(this.campaign).n;
        return { exists:count>0,sceneCount:count,next:{ sceneNumber:row.scene_high_water+1,sceneId:String(row.scene_high_water+1).padStart(3,'0') },head:this.head().token };
    }
    scenes(ids) {
        if(!Array.isArray(ids) || ids.length>200 || ids.some(id=>typeof id!=='string' || !/^\d+$/.test(id))) fail('invalid-scene-page');
        return this.db.prepare('SELECT a.display_alias AS sceneId,t.user_text,r.text,r.hash,r.id AS revisionId FROM turn_scene_aliases a JOIN turns t ON t.campaign=a.campaign AND t.id=a.turn_id JOIN turn_revisions r ON r.campaign=t.campaign AND r.id=t.current_revision WHERE a.campaign=? AND a.display_alias IN(SELECT value FROM json_each(?)) AND t.tombstone=0 ORDER BY t.accepted_commit').all(this.campaign,JSON.stringify([...new Set(ids)]));
    }
    maintain({ turn,expectedRevision,text,userText,operationKey,sequence,lineageOperationKey=operationKey,sourceFamily='host-maintenance',sourceLocator='assistant-edit' }) {
        const previous=this.db.prepare('SELECT * FROM turns WHERE campaign=? AND id=? AND tombstone=0').get(this.campaign,turn);
        if(!this.db.inTransaction || !previous || previous.current_revision!==expectedRevision || typeof text!=='string' || !text.trim() || userText!==undefined && typeof userText!=='string') fail('narrative-maintenance-conflict');
        userText ??= previous.user_text;
        const revision=this.allocator.allocate('revision',this.campaign),hash=storyHash(text);
        this.db.prepare('INSERT INTO turn_revisions(campaign,id,turn_id,text,hash,draft_revision,created_commit,user_text) VALUES (?,?,?,?,?,NULL,?,?)').run(this.campaign,revision,turn,text,hash,sequence,userText);
        this.db.prepare('UPDATE turns SET current_revision=?,user_text=? WHERE campaign=? AND id=?').run(revision,userText,this.campaign,turn);
        this.db.prepare('UPDATE fts_sources SET active=0 WHERE campaign=? AND revision=?').run(this.campaign,expectedRevision);
        this.db.prepare('INSERT INTO fts_sources VALUES (?,?,?,?,1)').run(this.campaign,revision,sequence,hash);
        this.db.prepare('INSERT INTO canonical_fts(campaign,revision,text) VALUES (?,?,?)').run(this.campaign,revision,text);
        this.db.prepare('INSERT INTO narrative_maintenance VALUES (?,?,?,?,?,?)').run(this.campaign,operationKey,turn,expectedRevision,revision,sequence);
        this.db.prepare('INSERT INTO turn_revision_lineage VALUES (?,?,?,?,?,?)').run(this.campaign,revision,expectedRevision,lineageOperationKey,sourceFamily,sourceLocator);
        return { id:turn,token:`revision-v1:${revision}`,revisionId:revision,hash };
    }
    remove({ turn,expectedRevision,operationKey,sequence }) {
        const authority=this.db.prepare("SELECT owner FROM domain_authority WHERE campaign=? AND domain='narrative-evidence'").get(this.campaign);
        // Legacy shadow capture may mirror supported legacy deletion. SQL-owned
        // fiction cannot be removed until continuity/rewind semantics exist.
        if(authority?.owner==='sqlite.canonical') fail('canonical-history-deletion-retired');
        const row=this.db.prepare('SELECT current_revision FROM turns WHERE campaign=? AND id=? AND tombstone=0').get(this.campaign,turn);
        if(!this.db.inTransaction || !row || row.current_revision!==expectedRevision) fail('narrative-maintenance-conflict');
        this.db.prepare('UPDATE turns SET tombstone=1 WHERE campaign=? AND id=?').run(this.campaign,turn);
        this.db.prepare('UPDATE fts_sources SET active=0 WHERE campaign=? AND revision=?').run(this.campaign,expectedRevision);
        this.db.prepare('INSERT INTO narrative_maintenance VALUES (?,?,?,?,?,?)').run(this.campaign,operationKey,turn,expectedRevision,expectedRevision,sequence);
        return { id:turn,token:`tombstone-v1:${turn}:${sequence}` };
    }
    append({ turnId, revisionId, userText, text, hash, draftRevision = null, sequence }) {
        if (!this.db.inTransaction || storyHash(text)!==hash) fail('invalid-narrative-insert');
        turnId ??= this.allocator.allocate('turn',this.campaign); revisionId ??= this.allocator.allocate('revision',this.campaign);
        this.db.prepare('INSERT INTO turns(campaign,id,user_text,accepted_commit,original_revision,current_revision) VALUES (?,?,?,?,?,?)').run(this.campaign,turnId,userText,sequence,revisionId,revisionId);
        this.db.prepare('INSERT INTO turn_revisions(campaign,id,turn_id,text,hash,draft_revision,created_commit,user_text) VALUES (?,?,?,?,?,?,?,?)').run(this.campaign,revisionId,turnId,text,hash,draftRevision,sequence,userText);
        this.db.prepare('INSERT INTO fts_sources VALUES (?,?,?,?,1)').run(this.campaign,revisionId,sequence,hash);
        this.db.prepare('INSERT INTO canonical_fts(campaign,revision,text) VALUES (?,?,?)').run(this.campaign,revisionId,text);
        return { turnId,revisionId,hash };
    }
    page({ after=0, limit=50, expectedHead, generation }={}) {
        if (!Number.isSafeInteger(after) || after<0 || !Number.isSafeInteger(limit) || limit<1 || limit>200) fail('invalid-page');
        const head=this.head(), storage=this.db.prepare('SELECT generation FROM campaign_storage WHERE campaign=?').get(this.campaign);
        if (expectedHead!==undefined && expectedHead!==head.token || generation!==undefined && generation!==storage?.generation) fail('stale-cursor');
        return { source:{ owner:'sqlite.canonical', head:head.token, generation:storage.generation }, rows:this.db.prepare('SELECT t.id,t.user_text,t.accepted_commit,r.id AS revision_id,r.text,r.hash FROM turns t JOIN turn_revisions r ON r.campaign=t.campaign AND r.id=t.current_revision WHERE t.campaign=? AND t.tombstone=0 AND t.accepted_commit>? ORDER BY t.accepted_commit LIMIT ?').all(this.campaign,after,limit) };
    }
    exportPage(options) {
        const page=this.page(options),ids=JSON.stringify(page.rows.map(row=>row.id)),aliases=this.db.prepare('SELECT turn_id,display_alias FROM turn_scene_aliases WHERE campaign=? AND turn_id IN(SELECT value FROM json_each(?))').all(this.campaign,ids);
        return { ...page,rows:page.rows.map(row=>({ ...row,sceneId:aliases.find(alias=>alias.turn_id===row.id)?.display_alias ?? fail('missing-scene-alias') })) };
    }
}

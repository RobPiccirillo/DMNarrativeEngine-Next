import { recordedHistory } from '../../services/canonicalAdoption/history.js';
import { canonical,fail,storyHash } from './value.js';

export function importNarrativeHistory({ db,campaign,allocator,narrative,input,ids,bind }) {
    const { documents }=input,history=recordedHistory(input),scenes=new Map();
    function sourceBinding(value) {
        const family=value.source.startsWith('acceptance:')?'acceptance':'archive';
        return { family,locator:value.source+':'+value.locator };
    }
    function create(value,candidate=null,sequence=null,operationKey=null,decision) {
        const commit=sequence ?? allocator.nextCommit(campaign,'import');
        const created=narrative.append({ turnId:candidate?ids.get(candidate.turnReference):undefined,userText:value.user,text:value.story,hash:storyHash(value.story),draftRevision:candidate?ids.get(candidate.revisionId):null,sequence:commit });
        const source=sourceBinding(value);
        bind(source.family,source.locator+'/turn','turn',created.turnId,value.scene,decision);
        const sceneNumber=Number(value.scene);
        if(!Number.isSafeInteger(sceneNumber) || sceneNumber<0) fail('ambiguous-legacy-scene-number');
        db.prepare('INSERT INTO turn_scene_aliases VALUES (?,?,?,?)').run(campaign,created.turnId,sceneNumber,value.scene);
        db.prepare('UPDATE campaign_storage SET scene_high_water=max(scene_high_water,?) WHERE campaign=?').run(sceneNumber,campaign);
        bind(source.family,source.locator+'/revision','revision',created.revisionId,null,decision);
        db.prepare('INSERT INTO turn_revision_lineage VALUES (?,?,?,?,?,?)').run(campaign,created.revisionId,null,operationKey,source.family,source.locator);
        const result={ ...created,...value,tombstone:false,originalRevision:created.revisionId };
        scenes.set(value.scene,result); return result;
    }
    for (const value of history.initial.values()) create(value);
    for (const event of history.events) {
        const key=event.kind==='acceptance'?event.command.logicalKey:`legacy-maintenance:${event.entry.generation}`;
        let sequence;
        if (event.kind==='acceptance') {
            const candidate=event.command.frozen.candidate,set=documents.get('drafts').sets.find(set=>set.id===candidate.setId),revision=set.revisions.find(row=>row.id===candidate.revisionId),scene=String(event.command.sceneNumber).padStart(3,'0');
            if (scenes.has(scene) || revision.hash!==candidate.hash) fail('ambiguous-accepted-scene-history');
            const decision='accepted-exchange:'+key;
            db.prepare('INSERT INTO adoption_decisions VALUES (?,?,?)').run(campaign,decision,canonical({ format:'accepted-exchange-link-v1',logicalKey:key,scene,turn:candidate.turnReference,revision:candidate.revisionId,hash:candidate.hash,sourceMessage:candidate.sourceMessageId,assistantMessage:candidate.assistantMessageId }));
            sequence=allocator.nextCommit(campaign,'import');
            create({ scene,user:candidate.archivedUserText,story:revision.text,source:'acceptance:commands/'+event.index,locator:'selected-revision' },candidate,sequence,key,decision);
        } else {
            if (event.archive) {
                const changed=new Set(event.entry.affectedScenes);
                for (const [scene,after] of event.archive) {
                    const before=scenes.get(scene);
                    if (!before) { if (!changed.has(scene)) fail('unrecorded-history-addition'); create(after); continue; }
                    if (before.user===after.user && before.story===after.story && !before.tombstone) continue;
                    if (!changed.has(scene)) fail('unrecorded-history-change');
                    const parent=before.revisionId,revision=allocator.allocate('revision',campaign),commit=allocator.nextCommit(campaign,'maintenance'),source=sourceBinding(after);
                    db.prepare('INSERT INTO turn_revisions(campaign,id,turn_id,text,hash,draft_revision,created_commit,user_text) VALUES (?,?,?,?,?,?,?,?)').run(campaign,revision,before.turnId,after.story,storyHash(after.story),null,commit,after.user);
                    db.prepare('UPDATE turns SET user_text=?,current_revision=?,tombstone=0 WHERE campaign=? AND id=?').run(after.user,revision,campaign,before.turnId);
                    db.prepare('UPDATE fts_sources SET active=0 WHERE campaign=? AND revision=?').run(campaign,parent);
                    db.prepare('INSERT INTO fts_sources VALUES (?,?,?,?,1)').run(campaign,revision,commit,storyHash(after.story));
                    db.prepare('INSERT INTO canonical_fts(campaign,revision,text) VALUES (?,?,?)').run(campaign,revision,after.story);
                    db.prepare('INSERT INTO narrative_maintenance VALUES (?,?,?,?,?,?)').run(campaign,key+':'+scene,before.turnId,parent,revision,commit);
                    db.prepare('INSERT INTO turn_revision_lineage VALUES (?,?,?,?,?,?)').run(campaign,revision,parent,key,source.family,source.locator);
                    bind(source.family,source.locator+'/revision','revision',revision);
                    Object.assign(before,after,{ revisionId:revision,hash:storyHash(after.story),tombstone:false });
                }
                for (const [scene,before] of scenes) if (!before.tombstone && !event.archive.has(scene)) {
                    if (!changed.has(scene)) fail('unrecorded-history-deletion');
                    const commit=allocator.nextCommit(campaign,'maintenance');
                    db.prepare('UPDATE turns SET tombstone=1 WHERE campaign=? AND id=?').run(campaign,before.turnId);
                    db.prepare('UPDATE fts_sources SET active=0 WHERE campaign=? AND revision=?').run(campaign,before.revisionId);
                    db.prepare('INSERT INTO narrative_maintenance VALUES (?,?,?,?,?,?)').run(campaign,key+':'+scene,before.turnId,before.revisionId,before.revisionId,commit);
                    before.tombstone=true;
                }
            }
            sequence=allocator.nextCommit(campaign,'maintenance');
        }
        const receipt=event.kind==='acceptance'?{ logicalKey:key,semanticRequest:event.command.semanticRequest,semanticDigest:event.command.semanticDigest,acknowledged:event.command.acknowledged,bundleDigest:event.command.frozen.bundleDigest ?? null,targetRegistry:event.command.frozen.targetRegistry,targets:event.command.steps.map(({ target,afterVersion })=>({ target,afterVersion })) }: { format:event.entry.format,generation:event.entry.generation,affectedScenes:event.entry.affectedScenes,operations:event.entry.operations.map(({ target,beforeVersion,afterVersion })=>({ target,beforeVersion,afterVersion })) };
        db.prepare('INSERT INTO legacy_history_receipts VALUES (?,?,?,?,?,?,?,?)').run(campaign,key,event.kind,event.before,event.after,sequence,`$/${event.kind==='acceptance'?'commands':'maintenance'}/${event.index}`,canonical(receipt));
    }
    const active=[...scenes].filter(([,value])=>!value.tombstone);
    const sourceHighWater=documents.get('acceptance')?.highWater ?? 0;
    if(!Number.isSafeInteger(sourceHighWater) || sourceHighWater<0) fail('ambiguous-legacy-scene-number');
    db.prepare('UPDATE campaign_storage SET scene_high_water=max(scene_high_water,?) WHERE campaign=?').run(sourceHighWater,campaign);
    if (canonical(active.map(([scene,value])=>[scene,value.user,value.story]))!==canonical([...history.current].map(([scene,value])=>[scene,value.user,value.story]))) fail('recorded-history-current-state-mismatch');
    return scenes;
}

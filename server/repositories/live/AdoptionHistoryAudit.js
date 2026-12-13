import { canonical,hash,storyHash } from './value.js';

export function auditAdoptedHistory({ db,campaign,input,mappings,add }) {
    const { documents,raw }=input,journal=documents.get('acceptance'),drafts=documents.get('drafts');
    const parse=bytes=>new Map((bytes?.toString('utf8') ?? '').split(/^(?=## SCENE )/m).flatMap(block=>{
        const scene=block.match(/^## SCENE (\d+)\r?\n/)?.[1]; if (!scene) return [];
        const user=block.match(/\*\*\[USER\]\*\*\r?\n([\s\S]*?)\r?\n\r?\n\*\*\[GM\]\*\*/)?.[1],story=block.match(/\*\*\[GM\]\*\*\r?\n([\s\S]*?)\r?\n\r?\n---(?:\r?\n)*$/)?.[1];
        return [[scene,{ user,story }]];
    }));
    const aliases=new Map();
    for(const row of mappings) if(row.compatibility_ref!==null && row.compatibility_ref!==undefined) { const key=JSON.stringify([row.kind,row.compatibility_ref]),ids=aliases.get(key) ?? new Set(); ids.add(row.canonical_id); aliases.set(key,ids); }
    const resolve=(alias,kind)=>{ const ids=aliases.get(JSON.stringify([kind,alias])); return ids?.size===1?[...ids][0]:null; };
    const current=parse(raw.get('archive'));
    const pending=[...(journal?.commands ?? []).map((command,index)=>({ before:command.frozen.candidate.expectedHead,after:command.resultingHead,command,index })),...(journal?.maintenance ?? []).map((entry,index)=>({ before:entry.beforeHead,after:entry.afterHead,entry,index }))],events=[];
    let sourceHead=drafts?.anchor.head;
    while (pending.length) {
        const next=pending.filter(event=>event.before===sourceHead);
        if (next.length!==1) { add('audit-history-head-chain-conflict','$'); return; }
        const event=next[0]; pending.splice(pending.indexOf(event),1); events.push(event); sourceHead=event.after;
    }
    const snapshots=[raw.get('archive'),...(journal?.maintenance ?? []).flatMap(entry=>entry.operations.filter(operation=>operation.target==='archive' && operation.afterBase64!==null).map(operation=>Buffer.from(operation.afterBase64,'base64')))];
    const firstAppend=journal?.commands[0]?.steps.find(step=>step.target==='archive'),prefixes=firstAppend?snapshots.filter(Boolean).map(bytes=>bytes.subarray(0,firstAppend.originalLength)):[];
    const initial=[...snapshots,...prefixes].find(bytes=>bytes && 'sha256:'+hash(bytes)===drafts?.anchor.sources.archive);
    const acceptedScenes=new Set((journal?.commands ?? []).map(row=>String(row.sceneNumber).padStart(3,'0'))),known=initial?parse(initial):!journal?new Map([...current].map(([scene,value])=>[scene,{ ...value }])):new Map();
    if(journal && !initial && drafts.anchor.sources.archive!=='absent') {
        const earliest=events.findIndex(event=>event.entry?.operations.some(operation=>operation.target==='archive'));
        const operation=earliest>=0?events[earliest].entry.operations.find(row=>row.target==='archive'):null,available=operation?parse(operation.afterBase64===null?null:Buffer.from(operation.afterBase64,'base64')):current;
        for(const [scene,value] of available) if(!acceptedScenes.has(scene)) {
            if(events.slice(0,earliest<0?events.length:earliest+1).some(event=>event.entry?.affectedScenes.includes(scene))) add('audit-initial-history-source-missing',scene);
            else known.set(scene,value);
        }
    }
    const revisions=new Set(),maintenance=[];
    const revisionFor=(scene,value,key)=>{
        const turn=resolve(scene,'turn');
        const revision=turn?db.prepare('SELECT r.id FROM turn_revisions r JOIN turn_revision_lineage l ON l.campaign=r.campaign AND l.revision=r.id WHERE r.campaign=? AND r.turn_id=? AND r.user_text=? AND r.text=? AND r.hash=? AND l.operation_key IS ?').get(campaign,turn,value.user,value.story,storyHash(value.story),key)?.id:null;
        if(revision) revisions.add(revision); return revision;
    };
    for (const [scene,value] of known) value.revision=revisionFor(scene,value,null);
    let previousSequence=0;
    for (const event of events) {
        const key=event.command?.logicalKey ?? `legacy-maintenance:${event.entry.generation}`,receipt=db.prepare('SELECT * FROM legacy_history_receipts WHERE campaign=? AND operation_key=?').get(campaign,key);
        if (!receipt || receipt.kind!==(event.command?'acceptance':'maintenance') || receipt.before_head!==event.before || receipt.after_head!==event.after || receipt.commit_sequence<=previousSequence) add('audit-history-receipt-order-mismatch',key);
        const priorSequence=previousSequence; previousSequence=receipt?.commit_sequence ?? previousSequence;
        const retainMaintenance=(scene,before,replacement)=>{
            maintenance.push({ operation_key:key+':'+scene,turn_id:resolve(scene,'turn'),original_revision:before.revision ?? null,replacement_revision:replacement ?? null });
            const row=db.prepare('SELECT commit_sequence FROM narrative_maintenance WHERE campaign=? AND operation_key=?').get(campaign,key+':'+scene);
            if(!row || row.commit_sequence<=priorSequence || row.commit_sequence>previousSequence) add('audit-maintenance-commit-mismatch',key+':'+scene);
            if(replacement && replacement!==before.revision && db.prepare('SELECT created_commit FROM turn_revisions WHERE campaign=? AND id=?').get(campaign,replacement)?.created_commit!==row?.commit_sequence) add('audit-maintenance-revision-commit-mismatch',key+':'+scene);
        };
        if (event.command) {
            const candidate=event.command.frozen.candidate,revision=drafts.sets.find(set=>set.id===candidate.setId).revisions.find(row=>row.id===candidate.revisionId),scene=String(event.command.sceneNumber).padStart(3,'0'),value={ user:candidate.archivedUserText,story:revision.text };
            value.revision=revisionFor(scene,value,key);
            if (!value.revision) add('audit-accepted-lineage-missing',key);
            known.set(scene,value);
        } else {
            const operation=event.entry.operations.find(operation=>operation.target==='archive'); if (!operation) continue;
            const after=parse(operation.afterBase64===null?null:Buffer.from(operation.afterBase64,'base64'));
            for (const scene of event.entry.affectedScenes) {
                const before=known.get(scene),next=after.get(scene);
                if (!next) { if(before && !before.deleted) retainMaintenance(scene,before,before.revision); known.set(scene,{ ...before,deleted:true }); continue; }
                const changed=!before || before.deleted || before.user!==next.user || before.story!==next.story;
                if (changed && before) {
                    const revision=revisionFor(scene,next,key);
                    if (!revision) add('audit-maintained-lineage-missing',key+':'+scene);
                    const parent=revision?db.prepare('SELECT parent_revision FROM turn_revision_lineage WHERE campaign=? AND revision=?').get(campaign,revision)?.parent_revision:null;
                    if (before.revision && parent!==before.revision) add('audit-maintained-parent-mismatch',key+':'+scene);
                    next.revision=revision;
                    retainMaintenance(scene,before,revision);
                } else next.revision=before?.revision ?? revisionFor(scene,next,null);
                known.set(scene,next);
            }
            for (const [scene,value] of after) if (!known.has(scene)) known.set(scene,{ ...value,revision:revisionFor(scene,value,null) });
        }
    }
    if(canonical([...revisions].sort())!==canonical(db.prepare('SELECT id FROM turn_revisions WHERE campaign=?').all(campaign).map(row=>row.id).sort())) add('audit-revision-coverage-mismatch','$');
    const sorted=rows=>rows.map(canonical).sort();
    if(canonical(sorted(maintenance))!==canonical(sorted(db.prepare('SELECT operation_key,turn_id,original_revision,replacement_revision FROM narrative_maintenance WHERE campaign=?').all(campaign)))) add('audit-maintenance-coverage-mismatch','$');
    const justified=new Set([1,...db.prepare('SELECT commit_sequence FROM shadow_refreshes WHERE campaign=?').all(campaign).map(row=>row.commit_sequence),...db.prepare('SELECT created_commit FROM turn_revisions WHERE campaign=?').all(campaign).map(row=>row.created_commit),...db.prepare('SELECT commit_sequence FROM legacy_history_receipts WHERE campaign=?').all(campaign).map(row=>row.commit_sequence),...db.prepare('SELECT commit_sequence FROM narrative_maintenance WHERE campaign=?').all(campaign).map(row=>row.commit_sequence)]);
    const commits=db.prepare('SELECT sequence,parent FROM commits WHERE campaign=? ORDER BY sequence').all(campaign);
    if(canonical(commits.map(row=>row.sequence))!==canonical([...justified].sort((a,b)=>a-b))) add('audit-commit-coverage-mismatch','$');
    for(const [index,row] of commits.entries()) if(row.parent!==(commits[index-1]?.sequence ?? null)) add('audit-commit-parent-mismatch',String(row.sequence));
    const visible=[...known].filter(([,row])=>!row.deleted).map(([scene,{ user,story }])=>({ scene,user,story }));
    if(canonical(visible)!==canonical([...current].map(([scene,value])=>({ scene,...value })))) add('audit-current-history-source-mismatch','$');
    const owned=new Map();
    for (const set of drafts?.sets ?? []) for (const id of [set.sourceMessageId,set.assistantMessageId]) owned.set(id,{ set,turn:resolve(set.turnReference,'turn') });
    const messages=documents.get('state').messages;
    messages.forEach((message,index)=>{
        if (message.sceneId && !owned.has(message.id)) { const turn=resolve(message.sceneId,'turn'); owned.set(message.id,{ turn }); const previous=messages[index-1]; if (previous?.role==='user') owned.set(previous.id,{ turn }); else add('audit-unbound-user-message',message.id); }
    });
    const accepted=db.prepare('SELECT * FROM accepted_message_links WHERE campaign=?').all(campaign),working=db.prepare('SELECT * FROM working_message_links WHERE campaign=?').all(campaign);
    let ownedCount=0;
    messages.forEach((message,index)=>{
        const binding=owned.get(message.id); if (!binding) return; ownedCount++;
        const sourceTurn=binding.turn && db.prepare('SELECT 1 FROM turns WHERE campaign=? AND id=?').get(campaign,binding.turn),actual=(sourceTurn?accepted:working).find(row=>row.legacy_id===message.id);
        if (!actual || actual.ordinal!==index || actual.role!==message.role || sourceTurn && actual.turn_id!==binding.turn || !sourceTurn && actual.draft_id!==resolve(binding.set.id,'draft')) add('audit-message-link-mismatch',message.id);
        const canonical=resolve(message.id,'message'); if (!actual || actual.id!==canonical) add('audit-message-identity-mismatch',message.id);
    });
    if (accepted.length+working.length!==ownedCount) add('audit-message-coverage-mismatch','$');
    if (!journal && current.size!==db.prepare('SELECT count(*) n FROM turns WHERE campaign=?').get(campaign).n) add('audit-prephase3-turn-coverage-mismatch','$');
    const sourceKeys=new Set((drafts?.transitions ?? []).map(transition=>transition.id));
    if (db.prepare('SELECT count(*) n FROM draft_transitions WHERE campaign=?').get(campaign).n!==sourceKeys.size) add('audit-transition-coverage-mismatch','$');
    for (const row of db.prepare('SELECT fields,binding FROM legacy_core_layout WHERE campaign=?').all(campaign)) {
        const binding=JSON.parse(row.binding);
        if (Object.values(binding).some(value=>typeof value==='object' && value!==null) || !Array.isArray(JSON.parse(row.fields))) add('audit-invalid-field-layout','$');
    }
    if (journal && canonical(events.map(event=>event.after))!==canonical(db.prepare('SELECT after_head FROM legacy_history_receipts WHERE campaign=? ORDER BY commit_sequence').all(campaign).map(row=>row.after_head))) add('audit-source-head-order-mismatch','$');
}

import { archiveRanges,archiveProse } from '../campaignMigration/readers.js';
import { fail,hash } from '../../repositories/live/value.js';

export function archiveEvidence(bytes,source) {
    const result=new Map();
    for (const range of archiveRanges(bytes)) {
        const block=bytes.subarray(range.start,range.end); if (!block.length) continue;
        const scene=block.toString('utf8').match(/^## SCENE (\d+)\r?\n/)?.[1],parts=archiveProse(block);
        if (!scene || parts.length!==2 || result.has(scene)) fail('ambiguous-history-archive');
        result.set(scene,{ scene,user: block.subarray(parts[0].start,parts[0].end).toString('utf8'),story:block.subarray(parts[1].start,parts[1].end).toString('utf8'),source,locator:`bytes:${range.start}:${range.end}` });
    }
    return result;
}
export function recordedHistory({ documents,raw }) {
    const journal=documents.get('acceptance'),drafts=documents.get('drafts'),current=archiveEvidence(raw.get('archive') ?? Buffer.alloc(0),'archive');
    if (!journal) return { current,events:[],initial:current };
    const remaining=[...journal.commands.map((command,index)=>({ kind:'acceptance',before:command.frozen.candidate.expectedHead,after:command.resultingHead,command,index })),...(journal.maintenance ?? []).map((entry,index)=>({ kind:'maintenance',before:entry.beforeHead,after:entry.afterHead,entry,index }))];
    const events=[]; let head=drafts.anchor.head;
    while (remaining.length) {
        const choices=remaining.filter(event=>event.before===head); if (choices.length!==1) fail('ambiguous-recorded-head-chain');
        const event=choices[0]; remaining.splice(remaining.indexOf(event),1); events.push(event); head=event.after;
    }
    if (head!==journal.head) fail('recorded-head-chain-conflict');
    const snapshots=events.filter(event=>event.kind==='maintenance').flatMap(event=>event.entry.operations.filter(operation=>operation.target==='archive').map(operation=>{
        const bytes=operation.afterBase64===null?Buffer.alloc(0):Buffer.from(operation.afterBase64,'base64');
        return { event,bytes,evidence:archiveEvidence(bytes,`acceptance:maintenance/${event.index}`) };
    }));
    const initialHash=drafts.anchor.sources.archive;
    let initialBytes=[raw.get('archive'),...snapshots.map(snapshot=>snapshot.bytes)].find(bytes=>bytes && 'sha256:'+hash(bytes)===initialHash);
    if (initialHash==='absent') initialBytes=Buffer.alloc(0);
    const firstAppend=events.find(event=>event.kind==='acceptance')?.command.steps.find(step=>step.target==='archive');
    if (!initialBytes && firstAppend?.originalLength===0) initialBytes=Buffer.alloc(0);
    const acceptedScenes=new Set(journal.commands.map(command=>String(command.sceneNumber).padStart(3,'0')));
    let initial;
    if (initialBytes) initial=archiveEvidence(initialBytes,'acceptance:anchor');
    else {
        initial=new Map();
        const first=snapshots[0]?.evidence ?? current,preceding=snapshots[0]?events.slice(0,events.indexOf(snapshots[0].event)+1):events;
        for (const [scene,value] of first) if (!acceptedScenes.has(scene)) {
            if (preceding.some(event=>event.kind==='maintenance' && event.entry.affectedScenes.includes(scene))) fail('unrecoverable-legacy-original-revision');
            initial.set(scene,value);
        }
        for (const event of preceding) if (event.kind==='maintenance') for (const scene of event.entry.affectedScenes) if (!acceptedScenes.has(scene) && !initial.has(scene)) fail('unrecoverable-legacy-original-revision');
    }
    for (const event of events) if (event.kind==='maintenance') event.archive=snapshots.find(snapshot=>snapshot.event===event)?.evidence ?? null;
    return { current,events,initial };
}

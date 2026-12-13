import fs from 'node:fs';
import path from 'node:path';
import { validateSnapshot, privacy } from '../campaignMigration/snapshot.js';
import { sourceIssues, archiveIssues } from '../campaignMigration/readers.js';
import { validateLifecycleSources } from '../lifecycleValidation.js';
import { duplicateJsonKeys } from '../../lib/jsonSourceIntegrity.js';
import { canonical, hash, fail } from '../../repositories/live/value.js';

function rejectDiagnostics(value) {
    if (!value || typeof value!=='object') return;
    for (const [field,child] of Object.entries(value)) {
        if (/^(?:reasoning|reasoning_content|reasoningContent|thinking|hiddenReasoning)$/i.test(field) && child!==null && (typeof child==='object' || typeof child==='string' && child.length>0)) fail('prohibited-canonical-diagnostic-source');
        rejectDiagnostics(child);
    }
}
export function assertSafeCanonicalInput(value) { privacy(value); rejectDiagnostics(value); }
export function assertTypedLegacyDraftSet(set) {
    assertSafeCanonicalInput(set);
    const allowed=(value,fields)=>{ if(Object.keys(value).some(key=>!fields.includes(key))) fail('unsupported-lifecycle-field'); };
    allowed(set,['id','campaignInstance','turnReference','sourceMessageId','assistantMessageId','archivedUserText','expectedHead','revisionOrder','revisions','attempts','selectedRevisionId','displayedRevisionId','selectionVersion','state','conflict']);
    for(const attempt of set.attempts) allowed(attempt,['id','setId','kind','sourceAttemptId','sourceRevisionId','profileId','modelAlias','callReference','status','generationPosition']);
    for(const revision of set.revisions) {
        allowed(revision,['id','setId','attemptId','parentRevisionId','reason','provenance','text','hash','metadata','generationPosition']);
        if(revision.metadata) allowed(revision.metadata,['revisionId','hash','version','sceneStakes','tagPresent']);
    }
}

export function sealedSources(snapshot) {
    const manifest=validateSnapshot(snapshot,{ canonicalSource:true }), raw=new Map(), documents=new Map();
    for (const source of manifest.sources) {
        if (source.presence!=='present') continue;
        const bytes=fs.readFileSync(path.join(snapshot,'source',source.path));
        if (hash(bytes)!==source.hash || bytes.length!==source.bytes || !Buffer.from(bytes.toString('utf8')).equals(bytes)) fail('invalid-adoption-source');
        raw.set(source.family,bytes);
        if (source.path.endsWith('.json')) {
            if (duplicateJsonKeys(bytes)) fail('duplicate-adoption-source-key');
            let value; try { value=JSON.parse(bytes.toString('utf8')); } catch { fail('invalid-adoption-json'); }
            privacy(value); rejectDiagnostics(value); documents.set(source.family,value);
        }
    }
    const lifecycle=validateLifecycleSources(suffix => {
        const source=manifest.sources.find(row=>row.path===`campaigns/${manifest.campaign}${suffix}` && row.presence==='present');
        return source?fs.readFileSync(path.join(snapshot,'source',source.path)):null;
    },manifest.policy==='host-frozen.v1' && manifest.hostFence?.sourceOwner?.format==='adopted-legacy-source-owner-v1'?{ legacyEpochs:manifest.hostFence.ownerControl?.legacyEpochs ?? [] }:{});
    if (!lifecycle.valid || lifecycle.unresolved) throw Object.assign(new Error('unresolved-adoption-lifecycle'),{ code:'unresolved-adoption-lifecycle',statusCode:409,findings:lifecycle.errors.map(code=>({ code,source:null,locator:null })) });
    const drafts=documents.get('drafts'),journal=documents.get('acceptance');
    if (documents.get('state')?.messages.some(message=>message.pendingCommit || message.commitFailed || message.swipeSet)) fail('pending-message-requires-explicit-legacy-resolution');
    for (const command of journal?.commands ?? []) rejectDiagnostics(JSON.parse(command.semanticRequest));
    if (drafts?.activeSetId || drafts?.sets.some(set=>!['accepted','acknowledged','closed','discarded'].includes(set.state)) || journal?.commands.some(command=>command.status!=='completed' || !command.acknowledged)) fail('pending-draft-requires-explicit-legacy-resolution');
    for (const set of drafts?.sets ?? []) assertTypedLegacyDraftSet(set);
    for (const source of manifest.sources) {
        const value=documents.get(source.family) ?? raw.get(source.family);
        const findings=sourceIssues(manifest,source,value,lifecycle.campaignInstance).filter(issue=>issue.severity==='cutover-blocking');
        if (findings.length) throw Object.assign(new Error('blocked-adoption-source'),{ code:'blocked-adoption-source',statusCode:409,findings });
        if (source.family==='archive' && source.presence==='present' && archiveIssues(source,raw.get('archive')).length) fail('ambiguous-adoption-archive');
    }
    for (const object of manifest.objects) if (object.required && !object.hash) fail('missing-adoption-asset');
    const pc=documents.get('state')?.context?.playerCharacter;
    const actors=[...(pc?[{ row:pc,family:'state',locator:'$/context/playerCharacter' }]:[]),
        ...['npcs','locations',...enemySourceDisposition({ manifest,documents }).families].flatMap(family=>(documents.get(family) ?? []).map((row,index)=>({ row,family,locator:'$/'+index })))];
    const rejectControl=(code,actor,fields)=>{
        const source=manifest.sources.find(source=>source.family===actor.family && source.presence==='present');
        throw Object.assign(new Error(code),{ code,statusCode:409,findings:[{ code,family:actor.family,source:source?.path,sourceHash:source?.hash,locator:actor.locator,fields }] });
    };
    for(const actor of actors) {
        const fields=['controller','primaryPc'].filter(field=>Object.hasOwn(actor.row,field));
        if(fields.length) rejectControl('unreviewed-actor-control-encoding',actor,fields);
        if(Object.hasOwn(actor.row,'isPC') && typeof actor.row.isPC!=='boolean') rejectControl('invalid-source-control-marker',actor,['isPC']);
        if(actor.family==='npcs' && actor.row.isPC===true && !pc) rejectControl('legacy-pc-location-requires-explicit-normalization',actor,['isPC']);
    }
    return { snapshot,manifest,raw,documents,lifecycle };
}
export function assertUniqueRows(rows) {
    if (!Array.isArray(rows) || rows.some(row=>!row || typeof row.id!=='string' || !row.id || row.id.startsWith('sid:1:c:')) || new Set(rows.map(row=>row.id)).size!==rows.length) fail('ambiguous-source-records');
}
export function enemySourceDisposition({ manifest,documents }) {
    const retired=documents.get('enemy-instances'),targets=manifest.sources.filter(source=>source.descriptor?.mod==='enemies' && source.descriptor.table==='instances');
    if (targets.length>1) fail('ambiguous-enemy-storage-descriptor');
    const target=targets[0],ledger=documents.get('migrations'),receipt=ledger?.adopted?.['mod.enemies.instances'];
    if (receipt) {
        if (ledger.version!==1 || receipt.from!=='.enemy-instances.json' || !Number.isFinite(receipt.at) || target?.descriptor.migrateFrom!=='.enemy-instances.json') fail('unbound-enemy-storage-adoption');
        if (target.presence!=='present') fail('missing-adopted-enemy-source');
        return { families:target.presence==='present'?[target.family]:[],superseded:retired!==undefined?['enemy-instances']:[],evidence:{ receipt,descriptorHash:target.descriptor.descriptorHash,target:target.path } };
    }
    if (retired!==undefined) {
        if (!Array.isArray(retired) || retired.length) fail('retired-enemy-source-requires-explicit-adoption');
        return { families:target?.presence==='present'?[target.family]:[],superseded:['enemy-instances'],evidence:{ disposition:'empty-retired-evidence' } };
    }
    return { families:target?.presence==='present'?[target.family]:[],superseded:[],evidence:null };
}
export function validateMirrors(documents) {
    const state=documents.get('state'),context=state?.context;
    if (!context || !Array.isArray(state.messages)) fail('missing-core-source');
    if (state.inventoryItems!==undefined && canonical(state.inventoryItems)!==canonical(context.inventoryItems ?? [])) fail('conflicting-inventory-mirror');
    if (state.playerCharacter!==undefined || state.characterProfileData?.hp!==undefined || context.onStageNpcIds!==undefined) fail('unreviewed-critical-mirror');
    if (['npcLedger','locationLedger','enemyInstances','modTables'].some(key=>Object.hasOwn(state,key))) fail('unreviewed-critical-mirror');
    if (context.playerCharacter?.isPC===false) fail('conflicting-pc-control');
    const pc=context.playerCharacter;
    if (pc && (typeof pc.id!=='string' || !pc.id || typeof pc.name!=='string')) fail('ambiguous-pc-record');
    const npcs=documents.get('npcs') ?? [];
    assertUniqueRows(npcs);
    if((pc && Object.hasOwn(pc,'isPC') && typeof pc.isPC!=='boolean') || npcs.some(npc=>Object.hasOwn(npc,'isPC') && typeof npc.isPC!=='boolean')) fail('invalid-source-control-marker');
    if (pc && npcs.some(npc=>npc.id===pc.id || npc.isPC===true)) fail('ambiguous-pc-npc-binding');
    if(!pc && npcs.some(npc=>npc.isPC===true)) fail('legacy-pc-location-requires-explicit-normalization');
    if (!pc && context.characterProfileData?.hp) fail('health-without-explicit-pc');
    return { state,context,pc };
}

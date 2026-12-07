import { prepareLegacyFields } from '../../lib/legacyFieldPatch.js';
import { assertSafeCanonicalInput } from '../../services/canonicalAdoption/source.js';
import { strip } from '../../services/canonicalAdoption/fields.js';
import { HostStateRepository } from './HostStateRepository.js';
import { createHostRecordFields } from './HostRecordFields.js';
import { canonical,fail } from './value.js';

function assertNoAutonomousHumanGoals(before,after) {
    const equal=(left,right)=>canonical(left ?? null)===canonical(right ?? null);
    if(['goals','goalRecords','actions','speech','opinions'].some(key=>!equal(before?.[key],after?.[key])) || ['medium','long'].some(key=>!equal(before?.wants?.[key],after?.wants?.[key]))) fail('human-controlled-agency-requires-user-action');
}

/** Turns the shared Phase 3 host plans into core commands plus checked residual data. */
export function prepareAcceptanceFields({ db,campaign,plans,previous,remainders,targetRegistry,candidate,additionalMessageLinks=[],messageOrdinalOffset=0 }) {
    const view=structuredClone(previous),familyFor=target=>targetRegistry[target]?.replace(/^\./,'').replace(/\.json$/,'') ?? fail('unbound-effect-family');
    const byTarget={ state:'state',npcs:'npcs',locations:'locations',index:'archive.index',chapters:'archive.chapters',entities:'entities',timeline:'timeline',divergence:'divergence',relationshipNpcToMc:'relationship-memory.npc-to-mc',relationshipNpcToNpc:'relationship-memory.npc-to-npc' };
    for(const plan of plans) {
        if(plan.target==='archive') {
            const block=Buffer.from(plan.afterBase64,'base64').toString('utf8'),header=block.match(/^## SCENE (\d+)\r?\n([\s\S]*?)\*\*\[USER\]\*\*/);
            if(!header || (view['archive.presentation'] ?? []).some(row=>row.compatibilityRef===header[1])) fail('invalid-accepted-presentation');
            view['archive.presentation']=[...(view['archive.presentation'] ?? []),{ compatibilityRef:header[1],header:header[2] }];
            continue;
        }
        if(plan.target==='drafts') continue;
        const family=byTarget[plan.target] ?? familyFor(plan.target);
        if(plan.kind==='replace') view[family]=JSON.parse(Buffer.from(plan.afterBase64,'base64').toString('utf8'));
        else if(plan.kind==='json-fields') view[family]=JSON.parse(prepareLegacyFields(Buffer.from(JSON.stringify(view[family])),plan.changes).after);
        else fail('unsupported-acceptance-effect');
    }
    assertSafeCanonicalInput(view);
    const records=createHostRecordFields(db,campaign,{ prepared:true,onStageIds:view.state.onStageNpcIds }),families={};
    const newOwner=db.prepare("SELECT count(*) n FROM domain_authority WHERE campaign=? AND stage IN('sqlite','retired')").get(campaign).n===6;
    if(newOwner && previous.state.context.playerCharacter && view.state.context.playerCharacter) assertNoAutonomousHumanGoals(previous.state.context.playerCharacter,view.state.context.playerCharacter);
    for(const before of newOwner?previous.npcs ?? []:[]) {
        const after=view.npcs?.find(row=>row.id===before.id); if(!after) continue;
        const control=db.prepare('SELECT controller FROM entity_control WHERE campaign=? AND entity=?').get(campaign,records.read.resolve(before.id,'entity'));
        if(!control) fail('missing-canonical-npc-control');
        if(control.controller!=='engine') assertNoAutonomousHumanGoals(before,after);
    }
    for(const [family,kind] of [['npcs','npc'],['locations','place'],['mod-enemies-instances','enemy']]) {
        if(view[family]===undefined) continue;
        const before=previous[family] ?? [],rows=view[family];
        families[family]=records.entityRows(kind,before,rows);
    }
    const incomingState=structuredClone(view.state);
    const inventoryWritten=plans.some(plan=>plan.target==='state' && plan.kind==='json-fields' && plan.changes.some(change=>change.path.length===2 && change.path[0]==='context' && change.path[1]==='inventory'));
    if(!inventoryWritten && (remainders['host.compatibility']?.inventory==='legacy-lines-v1' || db.prepare("SELECT 1 FROM legacy_core_layout WHERE campaign=? AND family='state' AND locator='context' AND json_extract(binding,'$.inventoryTextProjection')=1").get(campaign))) delete incomingState.context.inventory;
    const { after,operations }=new HostStateRepository(db,campaign).prepare({ incoming:incomingState,previous:previous.state,remainders,acceptingMessageIds:[candidate.assistantMessageId,...additionalMessageLinks.map(row=>row.legacy_id)],additionalMessageLinks,records,messageOrdinalOffset });
    Object.assign(after,families);
    if(view['archive.index']) {
        const window=new Set(previous['archive.index']?.map(row=>row.sceneId) ?? []);
        after['archive.index']=[...(remainders['archive.index'] ?? []).filter(row=>!window.has(row.compatibilityRef)),...view['archive.index'].map(row=>({ compatibilityRef:row.sceneId,...strip(row,['sceneId','acceptanceCommandId','revisionId','contentHash']) }))];
    }
    for(const [family,value] of Object.entries(view)) if(!['state','npcs','locations','mod-enemies-instances','archive.index','drafts','acceptance','host.compatibility'].includes(family)) after[family]=structuredClone(value);
    // Presence and inventory references must be released before actor retirement.
    // Keep creation/update order stable; this is shared by live acceptance and shadow.
    const changes=[...operations.filter(row=>row.kind!=='entity.retire'),...operations.filter(row=>row.kind==='entity.retire')];
    return { changes,remainders:after,sourceView:view };
}

import { legacyInventoryLines } from '../../services/canonicalAdoption/fields.js';
import { DraftRepository } from './DraftRepository.js';
import { fail } from './value.js';

/** Current compatibility views, distinct from sealed-source reconstruction. */
export class LiveProjectionRepository {
    constructor(db,campaign) { this.db=db; this.campaign=campaign; }
    project(remainders,{ messageOffset=0,messageLimit=100,includeIndex=false,indexLimit=null }={}) {
        const all=(sql,...args)=>this.db.prepare(sql).all(this.campaign,...args),one=(sql,...args)=>this.db.prepare(sql).get(this.campaign,...args);
        const mappings=[...all("SELECT kind,canonical_id,compatibility_ref FROM identity_adoptions WHERE campaign=? AND kind IN('entity','item') AND compatibility_ref IS NOT NULL"),...all("SELECT kind,canonical_id,alias AS compatibility_ref FROM runtime_aliases WHERE campaign=? AND kind IN('entity','item')")],aliasCache=new Map();
        const alias=(id,kind)=>{
            const key=kind+':'+id; if(aliasCache.has(key)) return aliasCache.get(key);
            const value=mappings.find(row=>row.kind===kind && row.canonical_id===id)?.compatibility_ref ?? one('SELECT alias FROM runtime_aliases WHERE campaign=? AND kind=? AND canonical_id=? ORDER BY alias LIMIT 1',kind,id)?.alias ?? one('SELECT compatibility_ref FROM identity_adoptions WHERE campaign=? AND kind=? AND canonical_id=? AND compatibility_ref IS NOT NULL ORDER BY rowid LIMIT 1',kind,id)?.compatibility_ref ?? one('SELECT compatibility_ref FROM shadow_identity_bindings WHERE campaign=? AND kind=? AND canonical_id=? ORDER BY compatibility_ref LIMIT 1',kind,id)?.compatibility_ref ?? id;
            aliasCache.set(key,value); return value;
        };
        const resolve=(reference,kind)=>{ const ids=[...new Set(mappings.filter(row=>row.kind===kind && row.compatibility_ref===reference).map(row=>row.canonical_id))]; if(ids.length!==1) fail('unbound-projection-remainder'); return ids[0]; };
        const clean=row=>{ const value=structuredClone(row ?? {}); delete value.compatibilityRef; return value; };
        const joined=structuredClone({ ...remainders,state:{ ...remainders.state,messages:[] } }),entities=all('SELECT e.*,e.rowid AS allocation_order,c.controller,c.primary_pc FROM entities e JOIN entity_control c ON c.campaign=e.campaign AND c.entity=e.id WHERE e.campaign=? AND e.tombstone=0');
        const aliases=all('SELECT entity,alias FROM entity_aliases WHERE campaign=? ORDER BY ordinal'),health=all('SELECT * FROM health_resources WHERE campaign=?'),conditions=all('SELECT * FROM conditions WHERE campaign=? AND ended_commit IS NULL ORDER BY ordinal'),presence=all('SELECT * FROM presence WHERE campaign=?');
        // Lookup the exact message locators through the existing composite key.
        // A numeric CAST/range behind OR would inspect the entire adopted history.
        const messageLocators=(remainders.state.messages ?? []).slice(messageOffset,messageOffset+messageLimit).map((_,index)=>'messages/'+(messageOffset+index));
        const layouts=[...all("SELECT * FROM legacy_core_layout WHERE campaign=? AND family IN('npcs','locations','mod-enemies-instances')"),...all("SELECT * FROM legacy_core_layout WHERE campaign=? AND family='state' AND locator IN(SELECT value FROM json_each(?))",JSON.stringify(['pc','profile','context','root',...messageLocators]))].map(row=>({ ...row,binding:JSON.parse(row.binding),fields:JSON.parse(row.fields) }));
        const actor=(entity,remainder)=>{
            const row=clean(remainder),layout=layouts.find(value=>value.binding.type==='entity' && value.binding.entity===entity.id),names=aliases.filter(value=>value.entity===entity.id).map(value=>value.alias),labels=conditions.filter(value=>value.entity===entity.id);
            row.id=alias(entity.id,'entity'); row[entity.kind==='enemy'?'displayName':'name']=entity.name;
            row.aliases=layout?.binding.aliasesEncoding==='array'?names:names.join(', ');
            if(['pc','npc'].includes(entity.kind)) {
                row.isPC=entity.kind==='pc'; delete row.condition;
                const condition=labels.find(value=>value.code==='legacy-condition'); if(condition) row.condition=condition.value;
            }
            if(entity.kind==='enemy') {
                row.conditions=labels.map(value=>value.value);
                for(const [resource,a,b] of [['hp','currentHp','maxHp'],['barrier','currentBarrier','maxBarrier']]) { const value=health.find(value=>value.entity===entity.id && value.resource===resource); if(value) { row[a]=value.current; row[b]=value.maximum; } }
            }
            return row;
        };
        for(const [family,kind] of [['npcs','npc'],['locations','place'],['mod-enemies-instances','enemy']]) {
            const residuals=remainders[family] ?? [],byId=new Map(residuals.map(row=>[resolve(row.compatibilityRef,'entity'),row])),order=new Map([...byId.keys()].map((id,index)=>[id,index]));
            if(residuals.length || entities.some(row=>row.kind===kind)) joined[family]=entities.filter(row=>row.kind===kind).sort((a,b)=>(order.get(a.id) ?? residuals.length+a.allocation_order)-(order.get(b.id) ?? residuals.length+b.allocation_order)).map(row=>actor(row,byId.get(row.id)));
        }
        const state=joined.state ?? fail('missing-live-state-remainder'),context=state.context ?? fail('missing-live-context-remainder'),pc=entities.find(row=>row.primary_pc===1),originalMessages=remainders.state.messages ?? [];
        if(pc) {
            context.playerCharacter=actor(pc,context.playerCharacter);
            if(context.characterProfileData) {
                const hp=health.find(value=>value.entity===pc.id && value.resource==='hp');
                if(hp) context.characterProfileData.hp={ ...context.characterProfileData.hp,current:hp.current,max:hp.maximum };
                context.characterProfileData.name=pc.name;
            }
            const current=presence.find(row=>row.entity===pc.id);
            if(current) { context.currentPlaceId=current.place===null?null:alias(current.place,'entity'); context.currentFeature=current.feature; }
        }
        if(!pc && state.playerCreationTemplate) context.characterProfileData={ ...context.characterProfileData,hp:structuredClone(state.playerCreationTemplate.hp) };
        if(one('SELECT on_stage_known FROM campaign_storage WHERE campaign=?').on_stage_known || presence.some(row=>row.on_stage!==null)) state.onStageNpcIds=presence.filter(row=>row.on_stage===1).sort((a,b)=>(a.on_stage_order ?? Infinity)-(b.on_stage_order ?? Infinity) || a.entity.localeCompare(b.entity)).map(row=>alias(row.entity,'entity'));
        const itemNotes=new Map((context.inventoryRemainders ?? []).map(row=>[resolve(row.compatibilityRef,'item'),row])),container=entities.find(row=>row.kind==='container'),holder=pc?.id ?? container?.id;
        const items=holder?all('SELECT i.*,i.rowid AS allocation_order FROM items i JOIN item_ownership o ON o.campaign=i.campaign AND o.item=i.id WHERE i.campaign=? AND o.holder=? AND o.end_commit IS NULL AND i.tombstone=0 ORDER BY i.rowid',holder):[],itemOrder=new Map([...itemNotes.keys()].map((id,index)=>[id,index]));
        items.sort((a,b)=>(itemOrder.get(a.id) ?? itemNotes.size+a.allocation_order)-(itemOrder.get(b.id) ?? itemNotes.size+b.allocation_order));
        context.inventoryItems=items.map(row=>({ ...clean(itemNotes.get(row.id)),id:alias(row.id,'item'),name:row.label,qty:row.quantity,...(row.category===null?{}:{ category:row.category }),...(row.equipped===null?{}:{ equipped:Boolean(row.equipped) }),...(row.status===null?{}:{ status:row.status }),...(row.compartment===null?{}:{ locationTag:row.compartment }) }));
        if(remainders['host.compatibility']?.inventory==='legacy-lines-v1' || layouts.some(row=>row.family==='state' && row.locator==='context' && row.binding.inventoryTextProjection)) context.inventory=legacyInventoryLines(context.inventoryItems);
        delete context.inventoryRemainders;
        const accepted=all('SELECT m.*,t.tombstone,r.text,r.user_text,a.display_alias FROM accepted_message_links m JOIN turns t ON t.campaign=m.campaign AND t.id=m.turn_id JOIN turn_revisions r ON r.campaign=t.campaign AND r.id=t.current_revision LEFT JOIN turn_scene_aliases a ON a.campaign=t.campaign AND a.turn_id=t.id WHERE m.campaign=? AND m.ordinal>=? AND m.ordinal<? ORDER BY m.ordinal',messageOffset,messageOffset+messageLimit);
        const indexSql=`SELECT t.id,r.hash,r.draft_revision,a.display_alias,COALESCE(o.command_id,legacy.command_id) AS acceptance_command_id FROM turns t JOIN turn_revisions r ON r.campaign=t.campaign AND r.id=t.original_revision JOIN turn_scene_aliases a ON a.campaign=t.campaign AND a.turn_id=t.id LEFT JOIN commits c ON c.campaign=t.campaign AND c.sequence=t.accepted_commit LEFT JOIN turn_revision_lineage l ON l.campaign=t.campaign AND l.revision=t.original_revision LEFT JOIN command_outcomes o ON o.campaign=t.campaign AND o.command_id=c.command_id AND o.domain='narrative-evidence' LEFT JOIN command_outcomes legacy ON legacy.campaign=t.campaign AND legacy.domain='narrative-evidence' AND legacy.mode='command-id' AND legacy.logical_key=l.operation_key AND o.command_id IS NULL WHERE t.campaign=? AND t.tombstone=0`;
        const index=includeIndex?(indexLimit===null?all(indexSql+' ORDER BY t.accepted_commit'):all(indexSql+' ORDER BY t.accepted_commit DESC LIMIT ?',indexLimit).reverse()):[];
        // Resolve revision aliases in batches, including older index entries.
        if(includeIndex) for(const sql of [
            "SELECT canonical_id,alias AS reference FROM runtime_aliases WHERE campaign=? AND kind='revision' ORDER BY alias",
            "SELECT canonical_id,compatibility_ref AS reference FROM identity_adoptions WHERE campaign=? AND kind='revision' AND compatibility_ref IS NOT NULL ORDER BY rowid",
            "SELECT canonical_id,compatibility_ref AS reference FROM shadow_identity_bindings WHERE campaign=? AND kind='revision' ORDER BY compatibility_ref",
        ]) for(const row of all(sql)) if(!aliasCache.has('revision:'+row.canonical_id)) aliasCache.set('revision:'+row.canonical_id,row.reference);
        if(includeIndex) for(const row of index) if(row.draft_revision && !aliasCache.has('revision:'+row.draft_revision)) aliasCache.set('revision:'+row.draft_revision,row.draft_revision);
        // Only the bounded recent message window needs full receipt payloads.
        const ids=[...new Set(accepted.map(row=>row.turn_id))];
        const acceptanceOutcomes=ids.flatMap(id=>{
            const origin=one('SELECT c.command_id,l.operation_key FROM turns t JOIN commits c ON c.campaign=t.campaign AND c.sequence=t.accepted_commit LEFT JOIN turn_revision_lineage l ON l.campaign=t.campaign AND l.revision=t.original_revision WHERE t.campaign=? AND t.id=?',id);
            const native=origin?.command_id?one("SELECT command_id,semantic_format,result FROM command_outcomes WHERE campaign=? AND command_id=? AND domain='narrative-evidence'",origin.command_id):null;
            const row=native ?? (origin?.operation_key?one("SELECT command_id,semantic_format,result FROM command_outcomes WHERE campaign=? AND domain='narrative-evidence' AND mode='command-id' AND logical_key=?",origin.operation_key):null);
            return row?[{ ...row,value:JSON.parse(row.result) }]:[];
        });
        const indexNotes=new Map((remainders['archive.index'] ?? []).map(row=>[row.compatibilityRef,row]));
        if(includeIndex) joined['archive.index']=index.map(row=>{
            return { ...clean(indexNotes.get(row.display_alias)),sceneId:row.display_alias,...(row.acceptance_command_id?{ acceptanceCommandId:row.acceptance_command_id }:{}),...(row.draft_revision?{ revisionId:alias(row.draft_revision,'revision'),contentHash:row.hash }:{}) };
        });
        const working=all('SELECT * FROM working_message_links WHERE campaign=? AND ordinal>=? AND ordinal<? ORDER BY ordinal',messageOffset,messageOffset+messageLimit),drafts=new Map();
        const draft=id=>{ if(!drafts.has(id)) drafts.set(id,new DraftRepository(this.db,this.campaign).load(id).set); return drafts.get(id); };
        state.messages=originalMessages.slice(messageOffset,messageOffset+messageLimit).flatMap((residual,index)=>{
            const ordinal=messageOffset+index,acceptedMessage=accepted.find(row=>row.ordinal===ordinal),workingMessage=working.find(row=>row.ordinal===ordinal),link=acceptedMessage ?? workingMessage;
            if(!link) return [clean(residual)];
            if(acceptedMessage?.tombstone) return [];
            const fields=layouts.find(row=>row.family==='state' && row.binding.message===link.id)?.fields ?? [];
            const value={ ...clean(residual),id:link.legacy_id,role:link.role };
            if(acceptedMessage) {
                value.content=link.role==='user'?acceptedMessage.user_text:acceptedMessage.text;
                const scene=acceptedMessage.display_alias;
                if(link.role==='assistant' && scene) value.sceneId=scene;
                if(fields.includes('displayContent')) value.displayContent=value.content;
                const set=link.role==='assistant'?one('SELECT d.id,d.state,s.selected,s.displayed,r.hash FROM draft_sets d JOIN draft_selection s ON s.campaign=d.campaign AND s.draft=d.id LEFT JOIN draft_revisions r ON r.campaign=s.campaign AND r.id=s.selected WHERE d.campaign=? AND d.turn_id=?',link.turn_id):null;
                if(set) {
                    value.draftStatus=set.state;
                    value.draftSetId=alias(set.id,'draft');
                    if(set.selected) value.selectedRevisionId=alias(set.selected,'revision');
                    if(set.displayed) value.displayedRevisionId=alias(set.displayed,'revision');
                    if(set.hash) value.draftHash=set.hash;
                }
                if(set || fields.includes('acceptanceBinding')) {
                    const original=one('SELECT r.hash,r.draft_revision FROM turns t JOIN turn_revisions r ON r.campaign=t.campaign AND r.id=t.original_revision WHERE t.campaign=? AND t.id=?',link.turn_id),outcome=acceptanceOutcomes.find(row=>row.value.turnId===link.turn_id || row.semantic_format==='legacy-story-accept-v1' && row.value.sceneId===scene);
                    if(!original || !outcome) fail('missing-accepted-message-outcome');
                    value.acceptanceBinding={ commandId:outcome.command_id,revisionId:alias(original.draft_revision,'revision'),hash:original.hash };
                }
            } else {
                const set=draft(link.draft_id),display=set.revisions.find(row=>row.id===(set.displayedRevisionId ?? link.revision_id));
                value.content=link.role==='user'?set.archivedUserText:display?.text ?? one('SELECT visible_abort_text FROM draft_attempts WHERE campaign=? AND id=?',link.attempt_id)?.visible_abort_text ?? '';
                if(fields.includes('displayContent')) value.displayContent=value.content;
                if(link.role==='assistant') Object.assign(value,{ draftSetId:alias(set.id,'draft'),draftStatus:set.state,...(set.selectedRevisionId?{ selectedRevisionId:alias(set.selectedRevisionId,'revision'),draftHash:set.revisions.find(row=>row.id===set.selectedRevisionId)?.hash }:{}),...(set.displayedRevisionId?{ displayedRevisionId:alias(set.displayedRevisionId,'revision') }:{}) });
            }
            return [value];
        });
        return joined;
    }
}

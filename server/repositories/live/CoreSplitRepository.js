import { canonical,fail } from './value.js';
import { IDENTITY_FIELDS,ITEM_FIELDS,ENEMY_CORE_FIELDS,strip,healthProfileRemainder,legacyInventoryLines } from '../../services/canonicalAdoption/fields.js';
import { enemySourceDisposition } from '../../services/canonicalAdoption/source.js';

export const MESSAGE_CORE_FIELDS=Object.freeze(['id','role','content','displayContent','sceneId','acceptanceBinding','draftSetId','selectedRevisionId','displayedRevisionId','draftHash','draftStatus','pendingCommit','commitFailed']);
export class CoreSplitRepository {
    constructor(db,campaign) { this.db=db; this.campaign=campaign; }
    alias(id,kind) {
        return this.db.prepare('SELECT compatibility_ref FROM identity_adoptions WHERE campaign=? AND canonical_id=? AND kind=? AND compatibility_ref IS NOT NULL ORDER BY rowid LIMIT 1').get(this.campaign,id,kind)?.compatibility_ref ?? this.db.prepare('SELECT compatibility_ref FROM shadow_identity_bindings WHERE campaign=? AND canonical_id=? AND kind=? ORDER BY compatibility_ref LIMIT 1').get(this.campaign,id,kind)?.compatibility_ref ?? this.db.prepare('SELECT alias FROM runtime_aliases WHERE campaign=? AND canonical_id=? AND kind=?').get(this.campaign,id,kind)?.alias ?? fail('missing-core-compatibility-alias');
    }
    resolve(alias,kind) {
        const rows=this.db.prepare('SELECT canonical_id FROM identity_adoptions WHERE campaign=? AND kind=? AND compatibility_ref=? UNION SELECT canonical_id FROM shadow_identity_bindings WHERE campaign=? AND kind=? AND compatibility_ref=? UNION SELECT canonical_id FROM runtime_aliases WHERE campaign=? AND kind=? AND alias=? LIMIT 2').all(this.campaign,kind,alias,this.campaign,kind,alias,this.campaign,kind,alias);
        if (rows.length!==1) fail('ambiguous-core-compatibility-alias');
        return rows[0].canonical_id;
    }
    layout(family,locator,source,fields,binding) {
        const selected=fields.filter(field=>Object.hasOwn(source,field));
        this.db.prepare('INSERT INTO legacy_core_layout VALUES (?,?,?,?,?)').run(this.campaign,family,locator,canonical(selected),canonical(binding));
        return selected;
    }
    refreshShadowLayouts(view) {
        if(!this.db.inTransaction || this.db.prepare("SELECT count(*) n FROM domain_authority WHERE campaign=? AND stage='shadow' AND first_write=0").get(this.campaign).n!==6 || this.db.prepare('SELECT gate FROM campaign_storage WHERE campaign=?').get(this.campaign)?.gate!=='candidate') fail('shadow-layout-not-candidate');
        const state=view.state,context=state.context,pc=context.playerCharacter,pcId=pc?this.resolve(pc.id,'entity'):null;
        this.db.prepare('DELETE FROM legacy_core_layout WHERE campaign=?').run(this.campaign);
        const actor=(family,locator,row,fields)=>this.layout(family,locator,row,fields,{ type:'entity',entity:this.resolve(row.id,'entity'),alias:row.id,aliasesEncoding:Array.isArray(row.aliases)?'array':'string' });
        if(pc) actor('state','pc',pc,[...IDENTITY_FIELDS,'condition']);
        for(const [family,fields] of [['npcs',[...IDENTITY_FIELDS,'condition']],['locations',['id','name','aliases']],['mod-enemies-instances',ENEMY_CORE_FIELDS]]) (view[family] ?? []).forEach((row,index)=>actor(family,'rows/'+index,row,fields));
        if(context.characterProfileData) this.layout('state','profile',context.characterProfileData,['hp',...(pc?['name']:[])],{ type:'profile',entity:pcId });
        this.layout('state','context',context,['currentPlaceId','currentFeature','inventoryItems','inventory'],{ type:'context',entity:pcId,emptyInventoryIsNull:context.inventory===null,inventoryTextProjection:typeof context.inventory==='string' && context.inventory.length>0 && context.inventory===legacyInventoryLines(context.inventoryItems ?? []) });
        this.layout('state','root',state,['onStageNpcIds','inventoryItems'],{ type:'state' });
        (context.inventoryItems ?? []).forEach((row,index)=>this.layout('state','items/'+index,row,ITEM_FIELDS,{ type:'item',item:this.resolve(row.id,'item'),alias:row.id }));
        const links=[...this.db.prepare('SELECT *,1 AS accepted FROM accepted_message_links WHERE campaign=?').all(this.campaign),...this.db.prepare('SELECT *,0 AS accepted FROM working_message_links WHERE campaign=?').all(this.campaign)];
        for(const link of links) {
            const row=state.messages[link.ordinal]; if(!row || row.id!==link.legacy_id || row.role!==link.role) fail('shadow-layout-message-conflict');
            const draft=link.accepted?this.db.prepare('SELECT id FROM draft_sets WHERE campaign=? AND turn_id=?').get(this.campaign,link.turn_id)?.id:link.draft_id;
            const scene=link.accepted?this.db.prepare('SELECT display_alias FROM turn_scene_aliases WHERE campaign=? AND turn_id=?').get(this.campaign,link.turn_id)?.display_alias:null;
            this.layout('state','messages/'+link.ordinal,row,MESSAGE_CORE_FIELDS,{ type:link.accepted?'accepted-message':'working-message',message:link.id,...(draft?{ set:draft }:{}),...(scene?{ scene }:{}) });
        }
        (view['archive.index'] ?? []).forEach((row,index)=>{
            const turn=this.db.prepare('SELECT turn_id FROM turn_scene_aliases WHERE campaign=? AND display_alias=?').get(this.campaign,row.sceneId)?.turn_id ?? fail('unbound-shadow-index-scene');
            this.layout('archive.index','rows/'+index,row,['sceneId','acceptanceCommandId','revisionId','contentHash'],{ type:'index',turn,scene:row.sceneId });
        });
    }
    extract(input,scenes,allocator,bind) {
        const documents=input.documents,remainders=Object.fromEntries([...documents].map(([family,value])=>[family,structuredClone(value)])),state=documents.get('state'),context=state.context,pc=context.playerCharacter;
        const entity=(family,locator,row,fields)=>{
            if (Object.hasOwn(row,'compatibilityRef')) fail('reserved-remainder-field');
            const id=this.resolve(row.id,'entity');
            this.layout(family,locator,row,fields,{ type:'entity',entity:id,alias:row.id,aliasesEncoding:Array.isArray(row.aliases)?'array':'string' });
            return { compatibilityRef:row.id,...strip(row,fields) };
        };
        for (const family of ['npcs','locations']) if (documents.has(family)) remainders[family]=documents.get(family).map((row,index)=>entity(family,`rows/${index}`,row,family==='npcs'?[...IDENTITY_FIELDS,'condition']:['id','name','aliases']));
        const enemySources=enemySourceDisposition(input);
        for (const family of enemySources.families) remainders[family]=documents.get(family).map((row,index)=>entity(family,`rows/${index}`,row,ENEMY_CORE_FIELDS));
        for (const family of enemySources.superseded) delete remainders[family];
        const pcId=pc?this.resolve(pc.id,'entity'):null;
        if (pc) remainders.state.context.playerCharacter=entity('state','pc',pc,[...IDENTITY_FIELDS,'condition']);
        if (context.characterProfileData) {
            const fields=['hp'];
            if (pc && Object.hasOwn(context.characterProfileData,'name')) {
                if (context.characterProfileData.name!==pc.name) fail('conflicting-player-name-mirror');
                fields.push('name');
            }
            this.layout('state','profile',context.characterProfileData,fields,{ type:'profile',entity:pcId });
            remainders.state.context.characterProfileData=healthProfileRemainder(strip(context.characterProfileData,fields.filter(field=>field!=='hp')));
        }
        if (Object.hasOwn(context,'inventoryRemainders')) fail('reserved-remainder-field');
        const items=context.inventoryItems ?? [];
        remainders.state.context.inventoryRemainders=items.map((row,index)=>{
            if (Object.hasOwn(row,'compatibilityRef')) fail('reserved-remainder-field');
            this.layout('state',`items/${index}`,row,ITEM_FIELDS,{ type:'item',item:this.resolve(row.id,'item'),alias:row.id });
            return { compatibilityRef:row.id,...strip(row,ITEM_FIELDS) };
        });
        const contextFields=['currentPlaceId','currentFeature','inventoryItems'];
        if (Object.hasOwn(context,'inventory')) {
            if (context.inventory!=='' && context.inventory!==null && context.inventory!==legacyInventoryLines(context.inventoryItems ?? [])) fail('unclassified-legacy-inventory-text');
            contextFields.push('inventory');
        }
        this.layout('state','context',context,contextFields,{ type:'context',entity:pcId,emptyInventoryIsNull:context.inventory===null,inventoryTextProjection:typeof context.inventory==='string' && context.inventory.length>0 && context.inventory===legacyInventoryLines(context.inventoryItems ?? []) });
        remainders.state.context=strip(remainders.state.context,contextFields);
        this.layout('state','root',state,['onStageNpcIds','inventoryItems'],{ type:'state' });
        delete remainders.state.onStageNpcIds; delete remainders.state.inventoryItems;
        const p3sets=documents.get('drafts')?.sets ?? [],owned=new Map();
        for (const set of p3sets) {
            const turn=[...scenes.values()].find(scene=>scene.turnId===this.resolve(set.turnReference,'turn'));
            for (const legacyId of [set.sourceMessageId,set.assistantMessageId]) owned.set(legacyId,{ set,turn });
        }
        state.messages.forEach((message,index)=>{
            if (message.sceneId && !owned.has(message.id)) {
                const turn=scenes.get(message.sceneId); if (!turn || message.role!=='assistant') fail('unbound-historical-scene-message');
                owned.set(message.id,{ turn });
                const user=state.messages[index-1];
                if (!user || user.role!=='user' || owned.has(user.id) || (user.displayContent ?? user.content)!==turn.user) fail('unbound-historical-user-message');
                owned.set(user.id,{ turn });
            }
        });
        remainders.state.messages=state.messages.map((message,index)=>{
            const source=owned.get(message.id); if (!source) return structuredClone(message);
            if (Object.hasOwn(message,'compatibilityRef') || Object.hasOwn(message,'swipeActiveIndex')) fail('unresolved-message-mirror');
            const id=allocator.allocate('message',this.campaign),role=message.role;
            if (!['user','assistant'].includes(role)) fail('invalid-owned-message-role');
            let binding;
            if (source.turn) {
                const revisions=this.db.prepare('SELECT id,text,user_text FROM turn_revisions WHERE campaign=? AND turn_id=? ORDER BY created_commit').all(this.campaign,source.turn.turnId);
                const choose=text=>{
                    const revision=revisions.find(row=>(role==='user'?row.user_text:row.text)===text);
                    if (!revision) fail('historical-message-prose-conflict'); return revision.id;
                };
                const revision=choose(message.content),display=Object.hasOwn(message,'displayContent')?choose(message.displayContent):null;
                this.db.prepare('INSERT INTO accepted_message_links VALUES (?,?,?,?,?,?,?,?)').run(this.campaign,id,message.id,index,role,source.turn.turnId,revision,display);
                binding={ type:'accepted-message',message:id,scene:source.turn.scene,set:source.set?this.resolve(source.set.id,'draft'):null };
            } else {
                const set=source.set,draft=this.resolve(set.id,'draft');
                let revision=null,attempt=null,display=null;
                if (role==='user') { if (message.content!==set.archivedUserText) fail('draft-source-message-conflict'); }
                else {
                    const visible=set.revisions.find(row=>row.text===message.content);
                    if (visible) revision=this.resolve(visible.id,'revision');
                    else {
                        const aborted=set.attempts.at(-1);
                        if (!aborted || !['aborted','failed','interrupted'].includes(aborted.status)) fail('unsealed-working-message-conflict');
                        attempt=this.resolve(aborted.id,'generation-attempt');
                        this.db.prepare('UPDATE draft_attempts SET visible_abort_text=? WHERE campaign=? AND id=?').run(message.content,this.campaign,attempt);
                    }
                    if (Object.hasOwn(message,'displayContent')) {
                        const shown=set.revisions.find(row=>row.text===message.displayContent);
                        if (!shown) fail('working-display-revision-conflict'); display=this.resolve(shown.id,'revision');
                    }
                }
                this.db.prepare('INSERT INTO working_message_links VALUES (?,?,?,?,?,?,?,?,?)').run(this.campaign,id,message.id,index,role,draft,revision,attempt,display);
                binding={ type:'working-message',message:id,set:draft };
            }
            bind('state',`$/messages/${index}`,'message',id,message.id);
            if (source.set && role==='user' && source.turn) {
                const journal=input.documents.get('acceptance'),commandIndex=journal.commands.findIndex(command=>command.frozen.candidate.setId===source.set.id),command=journal.commands[commandIndex];
                bind('acceptance',`$/commands/${commandIndex}/source-message`,'message',id,command.frozen.command.provenance.message.id,'accepted-exchange:'+command.logicalKey);
            }
            this.layout('state',`messages/${index}`,message,MESSAGE_CORE_FIELDS,binding);
            return { compatibilityRef:message.id,...strip(message,MESSAGE_CORE_FIELDS) };
        });
        if (documents.has('archive.index')) remainders['archive.index']=documents.get('archive.index').map((row,index)=>{
            if (!scenes.has(row.sceneId)) fail('unbound-index-scene');
            this.layout('archive.index',`rows/${index}`,row,['sceneId','acceptanceCommandId','revisionId','contentHash'],{ type:'index',turn:scenes.get(row.sceneId).turnId,scene:row.sceneId });
            return { compatibilityRef:row.sceneId,...strip(row,['sceneId','acceptanceCommandId','revisionId','contentHash']) };
        });
        delete remainders.drafts; delete remainders.acceptance;
        const archive=(input.raw.get('archive') ?? Buffer.alloc(0)).toString('utf8'),starts=[...archive.matchAll(/^## SCENE (\d+)\r?\n/gm)];
        remainders['archive.presentation']=starts.map((match,index)=>{
            const block=archive.slice(match.index+match[0].length,starts[index+1]?.index ?? archive.length),user=block.indexOf('**[USER]**');
            if(user<0) fail('missing-archive-presentation-boundary');
            return { compatibilityRef:match[1],header:block.slice(0,user) };
        });
        return remainders;
    }
    values(binding,fields,joined) {
        const one=(sql,...args)=>this.db.prepare(sql).get(this.campaign,...args) ?? fail('missing-adopted-core-field');
        if (binding.type==='entity') {
            const row=one('SELECT * FROM entities WHERE campaign=? AND id=?',binding.entity),conditions=this.db.prepare('SELECT code,value FROM conditions WHERE campaign=? AND entity=? AND ended_commit IS NULL ORDER BY ordinal').all(this.campaign,binding.entity),aliases=this.db.prepare('SELECT alias FROM entity_aliases WHERE campaign=? AND entity=? ORDER BY ordinal').all(this.campaign,binding.entity).map(row=>row.alias);
            const values={ id:binding.alias,name:row.name,displayName:row.name,aliases:binding.aliasesEncoding==='array'?aliases:aliases[0] ?? '',isPC:row.kind==='pc' };
            if (fields.includes('condition')) values.condition=conditions.find(row=>row.code==='legacy-condition')?.value ?? fail('missing-adopted-condition');
            if (fields.includes('conditions')) values.conditions=conditions.map(row=>row.value);
            for (const [kind,a,b] of [['hp','currentHp','maxHp'],['barrier','currentBarrier','maxBarrier']]) if (fields.includes(a) || fields.includes(b)) {
                const resource=one('SELECT * FROM health_resources WHERE campaign=? AND entity=? AND resource=?',binding.entity,kind); values[a]=resource.current; values[b]=resource.maximum;
            }
            return values;
        }
        if (binding.type==='item') {
            const row=one('SELECT * FROM items WHERE campaign=? AND id=?',binding.item);
            return { id:binding.alias,name:row.label,qty:row.quantity,category:row.category,equipped:row.equipped===null?null:Boolean(row.equipped),status:row.status,locationTag:row.compartment };
        }
        if (binding.type==='profile') {
            const values={};
            if (fields.includes('hp')) { const row=one("SELECT current,maximum FROM health_resources WHERE campaign=? AND entity=? AND resource='hp'",binding.entity); values.hp={ ...joined.state.context.characterProfileData.hp,current:row.current,max:row.maximum }; }
            if (fields.includes('name')) values.name=one('SELECT name FROM entities WHERE campaign=? AND id=?',binding.entity).name;
            return values;
        }
        if (binding.type==='context') {
            const values={ inventoryItems:joined.state.context.inventoryRemainders,inventory:binding.emptyInventoryIsNull?null:binding.inventoryTextProjection?legacyInventoryLines(joined.state.context.inventoryRemainders ?? []):'',currentPlaceId:null,currentFeature:null };
            if (fields.includes('currentPlaceId') || fields.includes('currentFeature')) {
                if (binding.entity) { const row=one('SELECT * FROM presence WHERE campaign=? AND entity=?',binding.entity);
                    values.currentPlaceId=row.place===null?null:this.alias(row.place,'entity'); values.currentFeature=row.feature; }
            }
            return values;
        }
        if (binding.type==='state') return { inventoryItems:structuredClone(joined.state.context.inventoryItems ?? joined.state.context.inventoryRemainders),onStageNpcIds:this.db.prepare('SELECT entity FROM presence WHERE campaign=? AND on_stage=1 ORDER BY on_stage_order IS NULL,on_stage_order,entity').all(this.campaign).map(row=>this.alias(row.entity,'entity')) };
        if (binding.type==='index') {
            const original=one('SELECT r.hash,r.draft_revision FROM turns t JOIN turn_revisions r ON r.campaign=t.campaign AND r.id=t.original_revision WHERE t.campaign=? AND t.id=?',binding.turn);
            const draft=this.db.prepare('SELECT id FROM draft_sets WHERE campaign=? AND turn_id=?').get(this.campaign,binding.turn);
            const accepted=draft?this.db.prepare("SELECT command_id FROM command_outcomes WHERE campaign=? AND semantic_format='legacy-story-accept-v1' AND json_extract(semantic,'$.command.payload.setId')=?").get(this.campaign,this.alias(draft.id,'draft')):null;
            return { sceneId:binding.scene,acceptanceCommandId:accepted?.command_id,revisionId:original.draft_revision?this.alias(original.draft_revision,'revision'):undefined,contentHash:original.hash };
        }
        const accepted=binding.type==='accepted-message',row=one(accepted?'SELECT * FROM accepted_message_links WHERE campaign=? AND id=?':'SELECT * FROM working_message_links WHERE campaign=? AND id=?',binding.message);
        const text=(revision,display=false)=>{
            if (accepted) { const r=one('SELECT text,user_text FROM turn_revisions WHERE campaign=? AND id=?',revision); return row.role==='user'?r.user_text:r.text; }
            if (row.role==='user') return one('SELECT source_action FROM draft_sets WHERE campaign=? AND id=?',row.draft_id).source_action;
            if (revision) return one('SELECT text FROM draft_revisions WHERE campaign=? AND id=?',revision).text;
            if (!display && row.attempt_id) return one('SELECT visible_abort_text FROM draft_attempts WHERE campaign=? AND id=?',row.attempt_id).visible_abort_text;
            fail('missing-working-message-evidence');
        };
        const values={ id:row.legacy_id,role:row.role,content:text(row.revision_id),pendingCommit:false,commitFailed:false,sceneId:binding.scene };
        if (fields.includes('displayContent')) values.displayContent=text(row.display_revision_id,true);
        if (binding.set) {
            const set=one('SELECT d.*,s.selected,s.displayed FROM draft_sets d JOIN draft_selection s ON s.campaign=d.campaign AND s.draft=d.id WHERE d.campaign=? AND d.id=?',binding.set),selected=set.selected?one('SELECT hash FROM draft_revisions WHERE campaign=? AND id=?',set.selected):null;
            Object.assign(values,{ draftSetId:this.alias(set.id,'draft'),selectedRevisionId:set.selected?this.alias(set.selected,'revision'):undefined,displayedRevisionId:set.displayed?this.alias(set.displayed,'revision'):undefined,draftHash:selected?.hash,draftStatus:set.state });
            if (fields.includes('acceptanceBinding')) {
                const outcome=one("SELECT command_id,semantic FROM command_outcomes WHERE campaign=? AND json_extract(semantic,'$.command.payload.setId')=?",this.alias(set.id,'draft')),candidate=JSON.parse(outcome.semantic).command.payload;
                values.acceptanceBinding={ commandId:outcome.command_id,revisionId:candidate.revisionId,hash:one('SELECT hash FROM draft_revisions WHERE campaign=? AND id=?',this.resolve(candidate.revisionId,'revision')).hash };
            }
        }
        return values;
    }
    join(remainders) {
        const joined=structuredClone(remainders),layouts=this.db.prepare('SELECT * FROM legacy_core_layout WHERE campaign=?').all(this.campaign);
        const priority=locator=>locator.startsWith('items/')?0:locator==='context'?2:locator==='root'?3:1;
        layouts.sort((a,b)=>priority(a.locator)-priority(b.locator));
        for (const layout of layouts) {
            const fields=JSON.parse(layout.fields),binding=JSON.parse(layout.binding); let target;
            if (layout.family!=='state') target=joined[layout.family][Number(layout.locator.split('/')[1])];
            else if (layout.locator==='pc') target=joined.state.context.playerCharacter;
            else if (layout.locator==='profile') target=joined.state.context.characterProfileData;
            else if (layout.locator==='context') target=joined.state.context;
            else if (layout.locator==='root') target=joined.state;
            else if (layout.locator.startsWith('items/')) target=joined.state.context.inventoryRemainders[Number(layout.locator.split('/')[1])];
            else target=joined.state.messages[Number(layout.locator.split('/')[1])];
            if (!target) fail('missing-legacy-remainder-record');
            const values=this.values(binding,fields,joined);
            delete target.compatibilityRef;
            for (const field of fields) { if (values[field]===undefined) fail('missing-derived-compatibility-field'); target[field]=values[field]; }
            if (layout.locator==='context' && fields.includes('inventoryItems')) target.inventoryItems=joined.state.context.inventoryRemainders;
        }
        delete joined.state.context.inventoryRemainders;
        return joined;
    }
}

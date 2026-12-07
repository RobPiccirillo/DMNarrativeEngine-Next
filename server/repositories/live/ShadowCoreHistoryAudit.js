import { applyLegacyFields } from '../../lib/legacyFieldPatch.js';
import { canonical } from './value.js';

const changed=(a,b,key)=>Object.hasOwn(a,key)!==Object.hasOwn(b,key) || Object.hasOwn(a,key) && canonical(a[key])!==canonical(b[key]);
const actors=documents=>{
    const state=documents.get('state'),rows=[];
    if(state.context.playerCharacter) rows.push({ kind:'pc',row:state.context.playerCharacter });
    for(const [family,kind] of [['npcs','npc'],['locations','place'],...[...documents.keys()].filter(key=>/^mod(?:-|\.)enemies(?:-|\.)instances$/.test(key)).map(key=>[key,'enemy'])]) for(const row of documents.get(family) ?? []) rows.push({ kind,row });
    return rows;
};
const selected=(value,fields)=>Object.fromEntries(fields.filter(key=>Object.hasOwn(value ?? {},key)).map(key=>[key,structuredClone(value[key])]));
export function criticalSourceFacts(documents) {
    const state=documents.get('state'),context=state.context,player=context.playerCharacter;
    const criticalContext=selected(context,['currentPlaceId','currentFeature','inventory']);
    if(player) criticalContext.playerCharacter=selected(player,['id','name','aliases','isPC','condition']);
    if(context.characterProfileData) {
        criticalContext.characterProfileData=selected(context.characterProfileData,player?['name']:[]);
        if(context.characterProfileData.hp) criticalContext.characterProfileData.hp=selected(context.characterProfileData.hp,['current','max']);
    }
    if(context.inventoryItems) criticalContext.inventoryItems=context.inventoryItems.map(row=>selected(row,['id','name','qty','category','equipped','status','locationTag']));
    const result={ state:{ context:criticalContext,...selected(state,['onStageNpcIds']) } };
    for(const [family,fields] of [['npcs',['id','name','aliases','isPC','condition']],['locations',['id','name','aliases']],...[...documents.keys()].filter(key=>/^mod(?:-|\.)enemies(?:-|\.)instances$/.test(key)).map(key=>[key,['id','displayName','aliases','currentHp','maxHp','currentBarrier','maxBarrier','conditions']])]) if(documents.has(family)) result[family]=documents.get(family).map(row=>selected(row,fields));
    return result;
}
/** Independently derive audit keys and versions from sealed baseline fields and
 * closed source effects. No production field adapter or mutation service is used. */
export function auditShadowCoreHistory({ baseline,currentDocuments,operations,resolve,resolveCollection,collectionBinding,db,campaign,add,additionalStateWrites=0,additionalLifecycleWrites=0 }) {
    const frames=new Map([...baseline.documents].map(([key,value])=>[key,structuredClone(value)])),versions=new Map(),conditionHistory=[],conditionMax=new Map(),activeConditions=new Map(),records=new Map(),retiredEntities=[],retiredHealth=[],retiredPresence=[],retiredItems=[],ownershipHistory=[];
    let stageVersion=frames.get('state').onStageNpcIds===undefined?0:1;
    const versionKey=(domain,key)=>domain+':'+key;
    const seed=(domain,key)=>versions.set(versionKey(domain,key),1);
    const initialState=frames.get('state');
    const conditions=(kind,row)=>kind==='enemy'?(row.conditions ?? []).map((code,ordinal)=>({ code,value:code,ordinal })):['pc','npc'].includes(kind) && row.condition!==undefined?[{ code:'legacy-condition',value:row.condition,ordinal:0 }]:[];
    const resources=(kind,row,state)=>kind==='pc'?state.context.characterProfileData?.hp?[['hp',state.context.characterProfileData.hp.current,state.context.characterProfileData.hp.max]]:[]:kind==='enemy'?[['hp',row.currentHp,row.maxHp],['barrier',row.currentBarrier,row.maxBarrier]].filter(([,a,b])=>a!==undefined || b!==undefined):[];
    for(const { kind,row } of actors(frames)) {
        const entity=resolve(row.id,'entity'); seed('identity-control',entity);
        if(kind==='pc' && (Object.hasOwn(initialState.context,'currentPlaceId') || Object.hasOwn(initialState.context,'currentFeature')) || kind==='npc' && initialState.onStageNpcIds!==undefined) seed('presence-location',entity);
        for(const [resource] of resources(kind,row,initialState)) seed('health-conditions',entity+':'+resource);
        for(const condition of conditions(kind,row)) {
            const key=entity+':'+condition.code,value={ entity,...condition,active_commit:null,ended_commit:null,version:1 };
            conditionHistory.push(value); conditionMax.set(key,1); activeConditions.set(key,value);
        }
    }
    const owner=state=>state.context.playerCharacter?{ holder:resolve(state.context.playerCharacter.id,'entity'),holder_kind:'entity' }:{ holder:resolveCollection(),holder_kind:'campaign-container' };
    for(const item of initialState.context.inventoryItems ?? []) { const id=resolve(item.id,'item'); seed('inventory',id); ownershipHistory.push({ item:id,...owner(initialState),start_commit:1,end_commit:null,version:1 }); }
    let collectionHolder=!initialState.context.playerCharacter && initialState.context.inventoryItems?.length?resolveCollection():null;
    if(collectionHolder) seed('identity-control',collectionHolder);
    for(const operation of operations) {
        if(!['acceptance','refresh'].includes(operation.kind) || operation.kind==='refresh' && !operation.documents) continue;
        const closed=operation.kind==='acceptance'?JSON.parse(operation.record):null,before=new Map([...frames].map(([key,value])=>[key,structuredClone(value)])),sequence=operation.projected_commit,expected=new Map();
        const push=(domain,id,key=id,token)=>{
            let version;
            if(token===undefined) { const full=versionKey(domain,key); version=(versions.get(full) ?? 0)+1; versions.set(full,version); token=`row-v1:${key}:${version}`; }
            expected.set(canonical([domain,id,key]),{ domain,record_id:id,record_key:key,resulting_version:token });
            return version;
        };
        try {
            if(operation.kind==='refresh') { for(const [family,value] of operation.documents) frames.set(family,structuredClone(value)); }
            else for(const plan of closed.frozen.plans) {
                if(plan.target==='archive' || plan.target==='drafts') continue;
                const family=closed.frozen.targetRegistry[plan.target]?.replace(/^\./,'').replace(/\.json$/,'');
                if(!family) { add('shadow-effect-family-unbound',operation.operation_key); continue; }
                if(plan.kind==='replace') frames.set(family,JSON.parse(Buffer.from(plan.afterBase64,'base64')));
                else if(plan.kind==='json-fields' && plan.target==='state') {
                    const patches=closed.steps.find(step=>step.id===plan.id).patches.filter(patch=>patch.path[0]!=='messages');
                    frames.set('state',JSON.parse(applyLegacyFields(Buffer.from(JSON.stringify(frames.get('state'))),patches)));
                } else add('shadow-core-history-proof-required',operation.operation_key+':'+plan.target);
            }
        } catch { add('shadow-field-before-chain-mismatch',operation.operation_key); }
        const oldState=before.get('state'),newState=frames.get('state'),oldActors=actors(before),newActors=actors(frames);
        if(collectionBinding?.operation_key===operation.operation_key) {
            if(collectionHolder || oldState.context.playerCharacter || newState.context.playerCharacter || !newState.context.inventoryItems?.length) add('shadow-collection-holder-source-conflict',operation.operation_key);
            collectionHolder=collectionBinding.container_id; push('identity-control',collectionHolder);
        }
        for(const { kind,row } of newActors) {
            const prior=oldActors.find(value=>value.row.id===row.id),entity=resolve(row.id,'entity'),name=kind==='enemy'?'displayName':'name';
            if(!prior || changed(prior.row,row,name) || changed(prior.row,row,'aliases')) push('identity-control',entity);
            if(!prior && kind==='npc' && newState.onStageNpcIds!==undefined) push('presence-location',entity);
            for(const [resource,current,maximum] of resources(kind,row,newState)) {
                const old=prior?resources(kind,prior.row,oldState).find(value=>value[0]===resource):null;
                if(!old || old[1]!==current || old[2]!==maximum) push('health-conditions',entity,entity+':'+resource);
            }
            const oldConditions=prior?conditions(kind,prior.row):[],newConditions=conditions(kind,row);
            for(const old of oldConditions) if(!newConditions.some(value=>value.code===old.code)) {
                const key=entity+':'+old.code,active=activeConditions.get(key);
                if(!active) add('shadow-condition-before-chain-mismatch',operation.operation_key+':'+key);
                else { active.ended_commit=sequence; activeConditions.delete(key); push('health-conditions',entity,key,`row-v1:${key}:${active.version+1}`); }
            }
            for(const value of newConditions) {
                const old=oldConditions.find(row=>row.code===value.code);
                if(old && canonical(old)===canonical(value)) continue;
                const key=entity+':'+value.code,active=activeConditions.get(key),version=(conditionMax.get(key) ?? 0)+1;
                if(active) active.ended_commit=sequence;
                const inserted={ entity,...value,active_commit:sequence,ended_commit:null,version }; conditionHistory.push(inserted); activeConditions.set(key,inserted); conditionMax.set(key,version);
                push('health-conditions',entity,key,`row-v1:${key}:${version}`);
            }
        }
        const retirementPresence=[];
        for(const old of oldActors) if(!newActors.some(value=>value.row.id===old.row.id)) {
            const entity=resolve(old.row.id,'entity'),version=push('identity-control',entity);
            retiredEntities.push({ id:entity,kind:old.kind,name:old.kind==='enemy'?old.row.displayName:old.row.name,version,tombstone:1,controller:old.kind==='place'?'none':old.kind==='pc'?'human':'engine',primary_pc:Number(old.kind==='pc') });
            for(const [resource,current,maximum] of resources(old.kind,old.row,oldState)) retiredHealth.push({ entity,resource,current,maximum });
            const key=versionKey('presence-location',entity);
            if(versions.has(key)) { retirementPresence.push(key); retiredPresence.push({ entity,place:null,feature:null,on_stage:0,on_stage_order:null }); }
        }
        const pc=newState.context.playerCharacter;
        if(changed(oldState.context,newState.context,'currentPlaceId') || changed(oldState.context,newState.context,'currentFeature')) push('presence-location',resolve(pc?.id,'entity'));
        if(newState.onStageNpcIds!==undefined && (oldState.onStageNpcIds===undefined || canonical(oldState.onStageNpcIds)!==canonical(newState.onStageNpcIds))) {
            expected.set('stage',{ domain:'presence-location',record_id:campaign,record_key:campaign,resulting_version:`stage-v1:${++stageVersion}` });
            for(const alias of new Set([...(oldState.onStageNpcIds ?? []),...newState.onStageNpcIds])) push('presence-location',resolve(alias,'entity'));
        }
        for(const key of retirementPresence) versions.set(key,versions.get(key)+1);
        if(!oldState.context.playerCharacter && pc) for(const item of oldState.context.inventoryItems ?? []) if(newState.context.inventoryItems?.some(row=>row.id===item.id)) {
            const id=resolve(item.id,'item'),previous=ownershipHistory.find(row=>row.item===id && row.end_commit===null);
            if(!previous || previous.holder_kind!=='campaign-container') add('shadow-holder-before-chain-mismatch',operation.operation_key+':'+item.id);
            else { previous.end_commit=sequence; ownershipHistory.push({ item:id,...owner(newState),start_commit:sequence,end_commit:null,version:previous.version+1 }); push('inventory',id); }
        }
        for(const item of newState.context.inventoryItems ?? []) {
            const old=oldState.context.inventoryItems?.find(row=>row.id===item.id),id=resolve(item.id,'item');
            if(!old || ['id','name','qty','category','equipped','status','locationTag'].some(key=>changed(old,item,key))) push('inventory',id);
            if(!old) ownershipHistory.push({ item:id,...owner(newState),start_commit:sequence,end_commit:null,version:1 });
        }
        for(const item of oldState.context.inventoryItems ?? []) if(!newState.context.inventoryItems?.some(row=>row.id===item.id)) {
            const id=resolve(item.id,'item'),version=push('inventory',id),ownership=ownershipHistory.find(row=>row.item===id && row.end_commit===null);
            if(ownership) ownership.end_commit=sequence; else add('shadow-ownership-before-chain-mismatch',operation.operation_key+':'+item.id);
            retiredItems.push({ id,label:item.name,category:item.category ?? null,quantity:item.qty,equipped:item.equipped==null?null:Number(item.equipped),status:item.status ?? null,compartment:item.locationTag ?? null,version,tombstone:1 });
        }
        if(closed) { const turn=resolve(closed.frozen.candidate.turnReference,'turn'),revision=db.prepare('SELECT original_revision FROM turns WHERE campaign=? AND id=?').get(campaign,turn)?.original_revision; push('narrative-evidence',turn,turn,revision ?? 'missing'); }
        records.set(sequence,[...expected.values()]);
    }
    const sorted=rows=>rows.map(canonical).sort(),compare=(code,actual,expected)=>{ if(canonical(sorted(actual))!==canonical(sorted(expected))) add(code,'$'); };
    if(canonical(criticalSourceFacts(frames))!==canonical(criticalSourceFacts(currentDocuments))) add('shadow-unrecorded-core-source-change','$');
    if(collectionBinding && collectionHolder!==collectionBinding.container_id) add('shadow-collection-holder-source-conflict','$');
    for(const [domain,query] of [
        ['identity-control','SELECT id AS key,version FROM entities WHERE campaign=?'],
        ['presence-location','SELECT entity AS key,version FROM presence WHERE campaign=?'],
        ['health-conditions',"SELECT entity||':'||resource AS key,version FROM health_resources WHERE campaign=?"],
        ['inventory','SELECT id AS key,version FROM items WHERE campaign=?'],
    ]) compare('shadow-row-version-coverage-mismatch:'+domain,db.prepare(query).all(campaign),[...versions].filter(([key])=>key.startsWith(domain+':')).map(([key,version])=>({ key:key.slice(domain.length+1),version })));
    if(db.prepare('SELECT count(*) n FROM entity_control WHERE campaign=? AND version<>1').get(campaign).n) add('shadow-control-version-mismatch','$');
    const storage=db.prepare('SELECT on_stage_version,lifecycle_version,state_version FROM campaign_storage WHERE campaign=?').get(campaign),accepted=operations.filter(row=>row.kind==='acceptance').length;
    if(storage.on_stage_version!==stageVersion || storage.lifecycle_version!==accepted+additionalLifecycleWrites || storage.state_version!==accepted+operations.filter(row=>row.kind==='refresh').length+additionalStateWrites) add('shadow-storage-version-mismatch','$');
    compare('shadow-retired-entity-mismatch',db.prepare('SELECT e.id,e.kind,e.name,e.version,e.tombstone,c.controller,c.primary_pc FROM entities e JOIN entity_control c ON c.campaign=e.campaign AND c.entity=e.id WHERE e.campaign=? AND e.tombstone=1').all(campaign),retiredEntities);
    compare('shadow-retired-item-mismatch',db.prepare('SELECT id,label,category,quantity,equipped,status,compartment,version,tombstone FROM items WHERE campaign=? AND tombstone=1').all(campaign),retiredItems);
    compare('shadow-ownership-history-mismatch',db.prepare('SELECT item,holder,holder_kind,start_commit,end_commit,version FROM item_ownership WHERE campaign=?').all(campaign),ownershipHistory);
    const retired=new Set(retiredEntities.map(row=>row.id)),retiredConditions=[...activeConditions.values()].filter(row=>retired.has(row.entity)).map(({ entity,code,value })=>({ entity,code,value }));
    return { records,conditionHistory,versions,stageVersion,retiredHealth,retiredPresence,retiredConditions,collectionHolder };
}

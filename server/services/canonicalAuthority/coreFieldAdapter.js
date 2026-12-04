import { canonical,fail } from '../../repositories/live/value.js';
import { IDENTITY_FIELDS,ITEM_FIELDS,ENEMY_CORE_FIELDS,strip,sourceAliases,healthProfileRemainder } from '../canonicalAdoption/fields.js';

const changed=(before,after,field)=>Object.hasOwn(before,field)!==Object.hasOwn(after,field) || Object.hasOwn(before,field) && canonical(before[field])!==canonical(after[field]);
const same=(a,b)=>canonical(a)===canonical(b);
const entityFields=kind=>kind==='enemy'?ENEMY_CORE_FIELDS:kind==='place'?['id','name','aliases']:[...IDENTITY_FIELDS,'condition'];
export function prepareEntityFieldWrite({ kind,before,after,read }) {
    if (!before || !after || before.id!==after.id || typeof after.id!=='string') fail('identity-change-requires-command');
    if(read.enforceControlWrites && (changed(before,after,'controller') || changed(before,after,'primaryPc'))) fail('control-change-requires-explicit-command');
    const entity=read.resolve(after.id,'entity'),operations=[],identity=read.identity(entity),name=kind==='enemy'?'displayName':'name';
    if (['pc','npc'].includes(kind) && Object.hasOwn(after,'isPC') && (typeof after.isPC!=='boolean' || after.isPC!==(kind==='pc'))) fail('control-change-requires-explicit-command');
    if (changed(before,after,name) || changed(before,after,'aliases')) {
        if (!Object.hasOwn(after,name)) fail('identity-field-removal-requires-command');
        operations.push({ kind:'entity.update-identity',entity,name:after[name],aliases:sourceAliases(after.aliases),expectedVersion:identity.version });
    }
    if (['pc','npc'].includes(kind) && changed(before,after,'condition')) {
        const previous=read.conditions(entity).find(row=>row.code==='legacy-condition');
        if (Object.hasOwn(after,'condition')) operations.push({ kind:'condition.add',entity,code:'legacy-condition',value:after.condition,expectedVersion:previous?.version ?? null });
        else operations.push({ kind:'condition.remove',entity,code:'legacy-condition',expectedVersion:previous?.version ?? null });
    }
    if (kind==='enemy') {
        for (const [resource,current,maximum] of [['hp','currentHp','maxHp'],['barrier','currentBarrier','maxBarrier']]) if (changed(before,after,current) || changed(before,after,maximum)) {
            if (!Object.hasOwn(after,current) || !Object.hasOwn(after,maximum)) fail('health-field-removal-requires-command');
            operations.push({ kind:'health.set',entity,resource,current:after[current],maximum:after[maximum],expectedVersion:read.health(entity,resource)?.version ?? null });
        }
        if (changed(before,after,'conditions')) {
            if (!Array.isArray(after.conditions) || new Set(after.conditions).size!==after.conditions.length || after.conditions.some(code=>typeof code!=='string')) fail('invalid-shared-conditions');
            const conditions=read.conditions(entity);
            for (const row of conditions) if (!after.conditions.includes(row.code)) operations.push({ kind:'condition.remove',entity,code:row.code,expectedVersion:row.version });
            after.conditions.forEach((code,ordinal)=>{ const previous=conditions.find(row=>row.code===code); if (!previous || previous.ordinal!==ordinal) operations.push({ kind:'condition.add',entity,code,value:code,ordinal,expectedVersion:previous?.version ?? null }); });
        }
    }
    return { operations,remainder:{ compatibilityRef:after.id,...strip(after,entityFields(kind)) } };
}
export function prepareInventoryFieldWrite({ before,after,read }) {
    if (!Array.isArray(before) || !Array.isArray(after) || new Set(after.map(row=>row.id)).size!==after.length) fail('ambiguous-inventory-write');
    if (before.length!==after.length || after.some(row=>!before.some(original=>original.id===row.id))) fail('inventory-create-remove-requires-command');
    const operations=[];
    const remainders=after.map(row=>{
        const original=before.find(item=>item.id===row.id),item=read.resolve(row.id,'item'),record=read.item(item);
        if (row.holderId!==undefined || row.ownerId!==undefined || row.entityId!==undefined) fail('inventory-holder-requires-transfer-command');
        if (ITEM_FIELDS.some(field=>changed(original,row,field))) {
            if (typeof row.name!=='string' || !Number.isFinite(row.qty) || row.qty<0) fail('invalid-item-update');
            operations.push({ kind:'item.update',item,label:row.name,quantity:row.qty,category:row.category ?? null,equipped:row.equipped ?? null,status:row.status ?? null,compartment:row.locationTag ?? null,expectedVersion:record.version });
        }
        return { compatibilityRef:row.id,...strip(row,ITEM_FIELDS) };
    });
    return { operations,remainders };
}
export function preparePresenceFieldWrite({ before,after,beforeOnStage,afterOnStage,read }) {
    const operations=[];
    if (changed(before,after,'currentPlaceId') || changed(before,after,'currentFeature')) {
        const entity=read.player(),previous=read.presence(entity),place=after.currentPlaceId==null?null:read.resolve(after.currentPlaceId,'entity');
        if (place && read.identity(place).kind!=='place') fail('presence-target-not-place');
        operations.push({ kind:'presence.set',entity,place,feature:after.currentFeature ?? null,onStage:previous?.on_stage==null?null:Boolean(previous.on_stage),expectedVersion:previous?.version ?? null });
    }
    if (afterOnStage!==undefined && (beforeOnStage===undefined || !same(beforeOnStage,afterOnStage))) {
        if (!Array.isArray(afterOnStage) || new Set(afterOnStage).size!==afterOnStage.length) fail('invalid-on-stage-write');
        operations.push({ kind:'presence.stage-known' });
        const entities=new Set([...(beforeOnStage ?? []),...afterOnStage].map(alias=>read.resolve(alias,'entity')));
        for (const entity of entities) {
            if (read.identity(entity).kind!=='npc') fail('invalid-on-stage-entity');
            const previous=read.presence(entity),index=afterOnStage.findIndex(alias=>read.resolve(alias,'entity')===entity);
            operations.push({ kind:'presence.set',entity,place:previous?.place ?? null,feature:previous?.feature ?? null,onStage:index>=0,onStageOrder:index>=0?index:null,expectedVersion:previous?.version ?? null });
        }
    }
    return operations;
}
export function preparePlayerFieldWrite({ before,after,read }) {
    const oldPc=before.playerCharacter,newPc=after.playerCharacter,oldProfile=before.characterProfileData ?? {},newProfile=after.characterProfileData ?? {};
    if (Boolean(oldPc)!==Boolean(newPc)) fail('player-create-remove-requires-command');
    if (!newPc) {
        if (changed(oldProfile,newProfile,'hp')) fail('health-without-explicit-pc');
        return { operations:[],playerRemainder:null,profileRemainder:structuredClone(newProfile) };
    }
    const plan=prepareEntityFieldWrite({ kind:'pc',before:oldPc,after:newPc,read });
    if (Object.hasOwn(newProfile,'name') && newProfile.name!==newPc.name) fail('conflicting-player-name-mirror');
    if (['current','max'].some(field=>changed(oldProfile.hp ?? {},newProfile.hp ?? {},field))) {
        if (!newProfile.hp || typeof newProfile.hp!=='object' || !Number.isFinite(newProfile.hp.current) || !Number.isFinite(newProfile.hp.max) || newProfile.hp.current<0 || newProfile.hp.current>newProfile.hp.max) fail('invalid-health-resource');
        const entity=read.player();
        plan.operations.push({ kind:'health.set',entity,resource:'hp',current:newProfile.hp.current,maximum:newProfile.hp.max,expectedVersion:read.health(entity,'hp')?.version ?? null });
    }
    return { operations:plan.operations,playerRemainder:plan.remainder,profileRemainder:healthProfileRemainder(strip(newProfile,['name'])) };
}

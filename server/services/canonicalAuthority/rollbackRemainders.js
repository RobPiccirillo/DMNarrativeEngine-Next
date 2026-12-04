import { IDENTITY_FIELDS,ITEM_FIELDS,ENEMY_CORE_FIELDS } from '../canonicalAdoption/fields.js';
import { assertLegacyRemainder } from './remainderFields.js';
import { canonical,fail } from '../../repositories/live/value.js';

const messageFields=['id','role','content','displayContent','sceneId','acceptanceBinding','draftSetId','selectedRevisionId','displayedRevisionId','draftHash','draftStatus','pendingCommit','commitFailed','swipeSet','swipeActiveIndex'];
const clean=value=>Object.fromEntries(Object.entries(structuredClone(value ?? {})).filter(([key])=>key!=='compatibilityRef'));
function core(source,remainder,fields) {
    const value=clean(remainder);
    for(const field of fields) { delete value[field]; if(Object.hasOwn(source ?? {},field)) value[field]=structuredClone(source[field]); }
    return value;
}
function rows(source,residuals,fields) {
    if(!Array.isArray(source) || !Array.isArray(residuals)) fail('invalid-rollback-remainder-collection');
    const byId=new Map(residuals.map(row=>[row.compatibilityRef,row]));
    if(byId.size!==residuals.length || source.length!==residuals.length || source.some(row=>!byId.has(row.id))) fail('rollback-remainder-identity-conflict');
    const originals=new Map(source.map(row=>[row.id,row]));
    return residuals.map(row=>core(originals.get(row.compatibilityRef),row,fields));
}

/** Assemble the retained file owner from sealed legacy core bytes and current
 * noncore remainders only. This function has no SQL or canonical projection input. */
export function mergeRollbackRemainders(frozen,remainders) {
    const result=structuredClone(frozen),residual=structuredClone(remainders);
    for(const [family,value] of Object.entries(residual)) assertLegacyRemainder(family,value);
    if(!frozen.state || !residual.state) fail('rollback-state-required');
    for(const [family,fields] of [['npcs',[...IDENTITY_FIELDS,'condition']],['locations',['id','name','aliases']],['mod-enemies-instances',ENEMY_CORE_FIELDS]]) {
        if(Object.hasOwn(frozen,family) || residual[family]?.length) result[family]=rows(frozen[family] ?? [],residual[family] ?? [],fields);
    }
    const before=frozen.state,old=before.context ?? {},state=structuredClone(residual.state),context=state.context ?? {};
    for(const field of ['currentPlaceId','currentFeature','inventory']) { delete context[field]; if(Object.hasOwn(old,field)) context[field]=structuredClone(old[field]); }
    if(old.playerCharacter) context.playerCharacter=core(old.playerCharacter,context.playerCharacter,[...IDENTITY_FIELDS,'condition','controller','primaryPc']);
    else if(context.playerCharacter && Object.keys(context.playerCharacter).length) fail('rollback-player-identity-conflict');
    if(old.characterProfileData || context.characterProfileData) {
        const profile=structuredClone(context.characterProfileData ?? {}),oldProfile=old.characterProfileData ?? {};
        if(old.playerCharacter) { delete profile.name; if(Object.hasOwn(oldProfile,'name')) profile.name=oldProfile.name; }
        if(oldProfile.hp) profile.hp=core(oldProfile.hp,profile.hp,['current','max']);
        context.characterProfileData=profile;
    }
    const inventory=rows(old.inventoryItems ?? [],context.inventoryRemainders ?? [],ITEM_FIELDS); delete context.inventoryRemainders;
    delete context.inventoryItems; if(Object.hasOwn(old,'inventoryItems')) context.inventoryItems=inventory;
    state.context=context;
    for(const field of ['onStageNpcIds','inventoryItems']) { delete state[field]; if(Object.hasOwn(before,field)) state[field]=field==='inventoryItems'?structuredClone(inventory):structuredClone(before[field]); }
    const sourceMessages=new Map((before.messages ?? []).map(row=>[row.id,row]));
    const restored=new Set();
    state.messages=(state.messages ?? []).map(row=>{
        if(!Object.hasOwn(row,'compatibilityRef')) return structuredClone(row);
        const source=sourceMessages.get(row.compatibilityRef);
        if(!source || restored.has(row.compatibilityRef)) fail('rollback-message-identity-conflict');
        restored.add(row.compatibilityRef); return core(source,row,messageFields);
    });
    // Every sealed owned message remains present. Unowned working/OOC messages
    // may have changed through the checked noncore cache while SQL owned play.
    for(const row of before.messages ?? []) if(row.sceneId || row.draftSetId || row.acceptanceBinding) {
        if(!state.messages.some(current=>current.id===row.id && canonical(core(row,{},messageFields))===canonical(core(current,{},messageFields)))) fail('rollback-owned-message-missing');
    }
    result.state=state;
    for(const [family,value] of Object.entries(residual)) {
        if(['state','npcs','locations','mod-enemies-instances','archive.index'].includes(family)) continue;
        result[family]=structuredClone(value);
    }
    if(residual['archive.index']) {
        const source=new Map((frozen['archive.index'] ?? []).map(row=>[row.sceneId,row]));
        result['archive.index']=residual['archive.index'].map(row=>{
            const original=source.get(row.compatibilityRef); if(!original) fail('rollback-index-identity-conflict');
            return core(original,row,['sceneId','acceptanceCommandId','revisionId','contentHash']);
        });
    }
    return result;
}

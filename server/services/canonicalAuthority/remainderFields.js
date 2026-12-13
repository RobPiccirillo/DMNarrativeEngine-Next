import { fail } from '../../repositories/live/value.js';

const has=(value,fields)=>fields.some(field=>Object.hasOwn(value ?? {},field));
const identity=['id','name','aliases','isPC'];
const item=['id','name','qty','category','equipped','status','locationTag'];
const message=['id','role','content','displayContent','sceneId','acceptanceBinding','draftSetId','selectedRevisionId','displayedRevisionId','draftHash','draftStatus','pendingCommit','commitFailed','swipeSet','swipeActiveIndex'];
const invalidHealthRemainder=value=>value!==undefined && (!value || typeof value!=='object' || Array.isArray(value) || has(value,['current','max']));
/** Exact adopted-field boundary. Callers retain the surrounding noncore data. */
export function assertLegacyRemainder(family,value) {
    let overlap=false;
    if (family==='state') {
        overlap=has(value,['onStageNpcIds','inventoryItems','playerCharacter','npcLedger','locationLedger','enemyInstances','modTables']) || has(value?.characterProfileData,['hp']) || has(value?.context,['currentPlaceId','currentFeature','inventoryItems','inventory','onStageNpcIds'])
            || Boolean(value?.context?.playerCharacter) && Object.hasOwn(value,'playerCreationTemplate')
            || has(value?.context?.playerCharacter,[...identity,'condition']) || invalidHealthRemainder(value?.context?.characterProfileData?.hp)
            || Boolean(value?.context?.playerCharacter) && has(value?.context?.characterProfileData,['name'])
            || (value?.context?.inventoryRemainders ?? []).some(row=>has(row,item))
            || (value?.messages ?? []).some(row=>Object.hasOwn(row,'compatibilityRef') && has(row,message));
    } else if (family==='npcs' || family==='locations' || /^(?:mod[-.]enemies[-.]instances|enemy-instances)$/.test(family)) {
        const fields=family==='npcs'?[...identity,'condition']:family==='locations'?['id','name','aliases']:['id','displayName','aliases','currentHp','maxHp','currentBarrier','maxBarrier','conditions'];
        overlap=!Array.isArray(value) || value.some(row=>has(row,fields));
    } else if (family==='archive.index') overlap=!Array.isArray(value) || value.some(row=>has(row,['sceneId','acceptanceCommandId','revisionId','contentHash']));
    else if (family==='drafts' || family==='acceptance') overlap=true;
    if (overlap) fail('legacy-effect-overlaps-core');
    return value;
}

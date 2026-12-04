import type { StableId } from './identity';
import type { MutationCommand } from './mutation';
import type { CommandKind } from './mutationVocabulary';
import type { CanonicalAcceptanceCandidate, CanonicalDraftSet } from './canonicalDraftLifecycle';
import { parseStableId } from './identity.js';

export const CANONICAL_CORE_DOMAINS = ['narrative-evidence','draft-messages','identity-control','presence-location','health-conditions','inventory'] as const;
export type CoreDomain = typeof CANONICAL_CORE_DOMAINS[number];
export type EntityKind = 'pc' | 'npc' | 'place' | 'container' | 'enemy';
export type ResourceKind = 'hp' | 'barrier';
export type HolderKind = 'entity' | 'place' | 'campaign-container';
export interface CoreItemFields {
    readonly label:string; readonly quantity:number; readonly category?:string | null;
    readonly equipped?:boolean | null; readonly status?:string | null; readonly compartment?:string | null;
}
export type CoreChange =
    | { readonly kind:'entity.update-identity'; readonly entity:StableId<'entity'>; readonly name:string; readonly aliases:readonly string[]; readonly expectedVersion:number }
    | { readonly kind:'entity.retire'; readonly entity:StableId<'entity'>; readonly expectedVersion:number }
    | { readonly kind:'entity.set-control'; readonly entity:StableId<'entity'>; readonly controller:'human' | 'engine' | 'none'; readonly expectedVersion:number }
    | { readonly kind:'presence.stage-known' }
    | { readonly kind:'presence.set'; readonly entity:StableId<'entity'>; readonly place:StableId<'entity'> | null; readonly feature:string | null; readonly onStage:boolean | null; readonly onStageOrder?:number | null; readonly expectedVersion:number | null }
    | { readonly kind:'health.set'; readonly entity:StableId<'entity'>; readonly resource:ResourceKind; readonly current:number; readonly maximum:number; readonly expectedVersion:number | null }
    | { readonly kind:'condition.add'; readonly entity:StableId<'entity'>; readonly code:string; readonly value:string; readonly ordinal?:number; readonly expectedVersion:number | null }
    | { readonly kind:'condition.remove'; readonly entity:StableId<'entity'>; readonly code:string; readonly expectedVersion:number }
    | ({ readonly kind:'item.create'; readonly item?:StableId<'item'>; readonly holder:StableId<'entity'>; readonly holderKind:HolderKind; readonly compatibilityAlias?:string } & CoreItemFields)
    | ({ readonly kind:'item.update'; readonly item:StableId<'item'>; readonly expectedVersion:number } & CoreItemFields)
    | { readonly kind:'item.retire'; readonly item:StableId<'item'>; readonly expectedVersion:number }
    | { readonly kind:'inventory.consume'; readonly item:StableId<'item'>; readonly quantity:number; readonly expectedVersion:number }
    | { readonly kind:'inventory.equip'; readonly item:StableId<'item'>; readonly equipped:boolean; readonly expectedVersion:number }
    | { readonly kind:'inventory.transfer'; readonly item:StableId<'item'>; readonly holder:StableId<'entity'>; readonly holderKind:HolderKind; readonly expectedVersion:number }
    | { readonly kind:'entity.create'; readonly entity?:StableId<'entity'>; readonly entityKind:EntityKind; readonly name:string; readonly aliases?:readonly string[]; readonly controller:'human' | 'engine' | 'none'; readonly primaryPc:boolean; readonly compatibilityAlias?:string }
    | { readonly kind:'story.maintain'; readonly turn:StableId<'turn'>; readonly expectedRevision:StableId<'revision'>; readonly text:string; readonly userText?:string }
    | { readonly kind:'story.remove'; readonly turn:StableId<'turn'>; readonly expectedRevision:StableId<'revision'> }
    | { readonly kind:'draft.visible'; readonly setId:StableId<'draft'>; readonly attemptId:StableId<'generation-attempt'>; readonly text:string; readonly expectedVersion:string };

const record=(value:unknown):value is Record<string,unknown>=>!!value && typeof value==='object' && !Array.isArray(value) && Object.getPrototypeOf(value)===Object.prototype;
const version=(value:unknown)=>typeof value==='number' && Number.isSafeInteger(value) && value>0;
const strings=(value:unknown)=>Array.isArray(value) && value.every(item=>typeof item==='string');
const id=(value:unknown,kind:string)=>!!parseStableId(value,kind);
const finite=(value:unknown):value is number=>typeof value==='number' && Number.isFinite(value);
const member=(value:unknown,values:readonly unknown[])=>values.includes(value);
/** Closed payload vocabulary. Host authorization and campaign/row currentness remain separate checks. */
export function isCoreChange(value:unknown):value is CoreChange {
    if(!record(value)) return false;
    const closed=(fields:string[])=>Object.keys(value).every(key=>['kind',...fields].includes(key));
    const entity=()=>id(value.entity,'entity'),item=()=>id(value.item,'item');
    const nullableVersion=()=>value.expectedVersion===null || version(value.expectedVersion);
    const holder=()=>id(value.holder,'entity') && member(value.holderKind,['entity','place','campaign-container']);
    const itemFields=()=>typeof value.label==='string' && finite(value.quantity) && value.quantity>=0 && ['category','status','compartment'].every(key=>value[key]===undefined || value[key]===null || typeof value[key]==='string') && (value.equipped===undefined || value.equipped===null || typeof value.equipped==='boolean');
    const optionalStrings=(key:string)=>value[key]===undefined || strings(value[key]);
    switch(value.kind) {
        case 'entity.create': return closed(['entity','entityKind','name','aliases','controller','primaryPc','compatibilityAlias']) && (value.entity===undefined || entity()) && member(value.entityKind,['pc','npc','place','container','enemy']) && typeof value.name==='string' && optionalStrings('aliases') && member(value.controller,['human','engine','none']) && typeof value.primaryPc==='boolean' && (value.compatibilityAlias===undefined || typeof value.compatibilityAlias==='string');
        case 'entity.update-identity': return closed(['entity','name','aliases','expectedVersion']) && entity() && typeof value.name==='string' && strings(value.aliases) && version(value.expectedVersion);
        case 'entity.retire': return closed(['entity','expectedVersion']) && entity() && version(value.expectedVersion);
        case 'entity.set-control': return closed(['entity','controller','expectedVersion']) && entity() && member(value.controller,['human','engine','none']) && version(value.expectedVersion);
        case 'presence.stage-known': return closed([]);
        case 'presence.set': return closed(['entity','place','feature','onStage','onStageOrder','expectedVersion']) && entity() && (value.place===null || id(value.place,'entity')) && (value.feature===null || typeof value.feature==='string') && (value.onStage===null || typeof value.onStage==='boolean') && (value.onStageOrder===undefined || value.onStageOrder===null || Number.isSafeInteger(value.onStageOrder) && Number(value.onStageOrder)>=0) && nullableVersion();
        case 'health.set': return closed(['entity','resource','current','maximum','expectedVersion']) && entity() && member(value.resource,['hp','barrier']) && finite(value.current) && finite(value.maximum) && value.current>=0 && value.maximum>=value.current && nullableVersion();
        case 'condition.add': return closed(['entity','code','value','ordinal','expectedVersion']) && entity() && typeof value.code==='string' && typeof value.value==='string' && (value.ordinal===undefined || Number.isSafeInteger(value.ordinal) && Number(value.ordinal)>=0) && nullableVersion();
        case 'condition.remove': return closed(['entity','code','expectedVersion']) && entity() && typeof value.code==='string' && version(value.expectedVersion);
        case 'item.create': return closed(['item','label','quantity','category','equipped','status','compartment','holder','holderKind','compatibilityAlias']) && (value.item===undefined || item()) && holder() && itemFields() && (value.compatibilityAlias===undefined || typeof value.compatibilityAlias==='string');
        case 'item.update': return closed(['item','label','quantity','category','equipped','status','compartment','expectedVersion']) && item() && itemFields() && version(value.expectedVersion);
        case 'item.retire': return closed(['item','expectedVersion']) && item() && version(value.expectedVersion);
        case 'inventory.consume': return closed(['item','quantity','expectedVersion']) && item() && finite(value.quantity) && value.quantity>0 && version(value.expectedVersion);
        case 'inventory.equip': return closed(['item','equipped','expectedVersion']) && item() && typeof value.equipped==='boolean' && version(value.expectedVersion);
        case 'inventory.transfer': return closed(['item','holder','holderKind','expectedVersion']) && item() && holder() && version(value.expectedVersion);
        case 'story.maintain': return closed(['turn','expectedRevision','text','userText']) && id(value.turn,'turn') && id(value.expectedRevision,'revision') && typeof value.text==='string' && (value.userText===undefined || typeof value.userText==='string');
        case 'story.remove': return closed(['turn','expectedRevision']) && id(value.turn,'turn') && id(value.expectedRevision,'revision');
        case 'draft.visible': return closed(['setId','attemptId','text','expectedVersion']) && id(value.setId,'draft') && id(value.attemptId,'generation-attempt') && typeof value.text==='string' && typeof value.expectedVersion==='string';
        default: return false;
    }
}
export interface CanonicalAcceptancePayload {
    readonly preparationKey:string;
    readonly candidate:CanonicalAcceptanceCandidate;
    readonly changes:readonly CoreChange[];
}
export interface CanonicalDraftPayload { readonly set:CanonicalDraftSet; readonly expectedLifecycleVersion:string | null }
export type CoreCommand<P = CoreChange | CanonicalAcceptancePayload | CanonicalDraftPayload> = MutationCommand<CommandKind,P>;

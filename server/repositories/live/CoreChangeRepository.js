import { isCoreChange } from '@narrative/engine/contracts/canonicalCore';
import { parseStableId,getStableIdCampaign } from '@narrative/engine/contracts/identity';
import { canonical,fail } from './value.js';

export const coreOperationDomain=kind=>kind==='state.save'?'identity-control':kind.startsWith('presence.')?'presence-location':kind.startsWith('health.') || kind.startsWith('condition.')?'health-conditions':kind.startsWith('entity.')?'identity-control':kind.startsWith('item.') || kind.startsWith('inventory.')?'inventory':kind.startsWith('draft.')?'draft-messages':['story.accept','story.maintain','story.remove'].includes(kind)?'narrative-evidence':undefined;
const object=value=>value!==null && typeof value==='object' && !Array.isArray(value);

/** Typed field application only. Callers must supply their live-command or
 * candidate-source guard; SQL live-role triggers still require command/outcome/latch. */
export function createCoreChangeWriter({ db,campaign,narrative,identity,presence,health,inventory,drafts }) {
    const domainFor=coreOperationDomain;
    const scoped=(id,kind)=>{ if (!parseStableId(id,kind) || getStableIdCampaign(id)!==campaign) fail('canonical-command-scope-conflict'); };
    return (operation,{ sequence,commandId,guard }={})=>{
        if(!db.inTransaction || typeof guard!=='function') fail('core-change-guard-required');
        if (!object(operation) || domainFor(operation.kind)===undefined) fail('unsupported-critical-operation');
        if(!isCoreChange(operation)) fail('invalid-critical-operation');
        if (operation.entity) scoped(operation.entity,'entity');
        if (operation.place) scoped(operation.place,'entity');
        if (operation.holder) scoped(operation.holder,'entity');
        if (operation.item) scoped(operation.item,'item');
        if (operation.turn) scoped(operation.turn,'turn');
        if (operation.setId) scoped(operation.setId,'draft');
        if (operation.attemptId) scoped(operation.attemptId,'generation-attempt');
        if(guard(operation)!==true) fail('core-change-not-authorized');
        switch (operation.kind) {
            case 'presence.stage-known': {
                const row=db.prepare('UPDATE campaign_storage SET on_stage_known=1,on_stage_version=on_stage_version+1 WHERE campaign=? RETURNING on_stage_version').get(campaign);
                return { domain:'presence-location',id:campaign,token:`stage-v1:${row.on_stage_version}` };
            }
            case 'story.maintain': return { domain:'narrative-evidence',...narrative.maintain({ ...operation,sequence,operationKey:commandId+':'+operation.turn }) };
            case 'story.remove': return { domain:'narrative-evidence',...narrative.remove({ ...operation,sequence,operationKey:commandId+':'+operation.turn }) };
            case 'draft.visible': return { domain:'draft-messages',...drafts.visible(operation) };
            case 'presence.set': presence.put(operation); return { domain:'presence-location',id:operation.entity,version:(operation.expectedVersion ?? 0)+1 };
            case 'health.set': health.put(operation); return { domain:'health-conditions',id:operation.entity,key:operation.entity+':'+operation.resource,version:(operation.expectedVersion ?? 0)+1 };
            case 'condition.add': return { domain:'health-conditions',...health.condition({ ...operation,sequence }) };
            case 'condition.remove': return { domain:'health-conditions',...health.removeCondition(operation,sequence) };
            case 'entity.update-identity': return { domain:'identity-control',...identity.update(operation) };
            case 'entity.set-control': return { domain:'identity-control',...identity.setControl(operation) };
            case 'entity.retire': return { domain:'identity-control',...identity.retire(operation) };
            case 'entity.create': {
                const id=identity.create({ id:operation.entity,kind:operation.entityKind,name:operation.name,controller:operation.controller,primaryPc:operation.primaryPc,aliases:operation.aliases });
                if(operation.compatibilityAlias) identity.claimAlias('entity',operation.compatibilityAlias,id,commandId);
                return { domain:'identity-control',id,version:1 };
            }
            case 'item.create': {
                const id=inventory.create({ ...operation,id:operation.item,sequence });
                if(operation.compatibilityAlias) identity.claimAlias('item',operation.compatibilityAlias,id,commandId);
                return { domain:'inventory',id,version:1 };
            }
            case 'inventory.consume':
            case 'item.update':
            case 'item.retire':
            case 'inventory.equip':
            case 'inventory.transfer': return { domain:'inventory',...inventory.mutate(operation,sequence) };
            default: fail('unsupported-critical-operation');
        }
    };
}

export function resolvePreparedCoreOperations(operations,{ allocator:campaignRepository,campaign }) {
        if(!Array.isArray(operations)) fail('closed-critical-changes-required');
        const issued=new Map(),prepared=value=>value && typeof value==='object' && value.type==='prepared-record-v1';
        const refKey=(value,kind)=>{
            if(!object(value) || Object.keys(value).some(key=>!['type','kind','key'].includes(key)) || value.type!=='prepared-record-v1' || value.kind!==kind || typeof value.key!=='string' || !/^\d+$/.test(value.key)) fail('invalid-prepared-record-reference');
            return canonical(value);
        };
        for(const operation of operations) {
            const kind=operation.kind==='entity.create'?'entity':operation.kind==='item.create'?'item':null,value=kind==='entity'?operation.entity:operation.item;
            if(kind && prepared(value)) {
                const key=refKey(value,kind); if(issued.has(key)) fail('duplicate-prepared-record-reference');
                issued.set(key,campaignRepository.allocate(kind,campaign));
            }
        }
        return operations.map(operation=>{
            const resolved={ ...operation };
            for(const [field,kind] of [['entity','entity'],['place','entity'],['holder','entity'],['item','item']]) if(prepared(resolved[field])) resolved[field]=issued.get(refKey(resolved[field],kind)) ?? fail('unbound-prepared-record-reference');
            return resolved;
        });
    }

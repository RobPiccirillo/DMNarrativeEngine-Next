import { CampaignRepository } from './CampaignRepository.js';
import { coreFieldReadCapability } from './CoreFieldReadRepository.js';
import { prepareEntityFieldWrite,prepareInventoryFieldWrite } from '../../services/canonicalAuthority/coreFieldAdapter.js';
import { sourceAliases,strip,IDENTITY_FIELDS,ENEMY_CORE_FIELDS,ITEM_FIELDS } from '../../services/canonicalAdoption/fields.js';
import { fail } from './value.js';

export function createHostRecordFields(db,campaign,{ prepared=false,onStageIds }={}) {
    const allocator=new CampaignRepository(db),base=coreFieldReadCapability(db,campaign),created=new Map(),operations=[],itemVersions=new Map();
    let preparedSequence=0;
    const allocate=kind=>prepared?{ type:'prepared-record-v1',kind,key:String(preparedSequence++) }:allocator.allocate(kind,campaign);
    function newAlias(alias,kind) {
        if(typeof alias!=='string' || !alias || alias.startsWith('sid:') || created.has(kind+':'+alias)) fail('invalid-new-record-alias');
        if(db.prepare('SELECT 1 FROM identity_adoptions WHERE campaign=? AND kind=? AND compatibility_ref=? LIMIT 1').get(campaign,kind,alias) || db.prepare('SELECT 1 FROM runtime_aliases WHERE campaign=? AND kind=? AND alias=?').get(campaign,kind,alias)) fail('canonical-alias-already-consumed');
    }
    const read={ ...base,
        resolve:(alias,kind)=>created.get(kind+':'+alias)?.id ?? base.resolve(alias,kind),
        identity:id=>[...created.values()].find(row=>row.kind==='entity' && row.id===id)?.entity ?? base.identity(id),
        health:(id,resource)=>[...created.values()].some(row=>row.id===id)?null:base.health(id,resource),
        conditions:id=>[...created.values()].some(row=>row.id===id)?[]:base.conditions(id),
        presence:id=>{ const row=[...created.values()].find(row=>row.id===id); return row?row.presence ?? null:base.presence(id); },
        player:()=>[...created.values()].find(row=>row.entity?.primary_pc===1)?.id ?? base.player(),
        item:id=>{ const row=base.item(id); return { ...row,version:itemVersions.get(id) ?? row.version }; },
    };
    function entityRows(kind,before,after) {
        if(!Array.isArray(before) || !Array.isArray(after) || new Set(after.map(row=>row?.id)).size!==after.length) fail('ambiguous-entity-write');
        const remainders=after.map(row=>{
            const original=before.find(value=>value.id===row.id);
            if(original) { const plan=prepareEntityFieldWrite({ kind,before:original,after:row,read }); operations.push(...plan.operations); return plan.remainder; }
            newAlias(row.id,'entity');
            if(read.enforceControlWrites && (row.controller!==undefined || row.primaryPc!==undefined)) fail('control-change-requires-explicit-command');
            const name=kind==='enemy'?row.displayName:row.name;
            if(typeof name!=='string' || ['pc','npc'].includes(kind) && row.isPC!==undefined && row.isPC!==(kind==='pc')) fail('invalid-new-entity');
            const id=allocate('entity'),aliases=sourceAliases(row.aliases),entity={ id,kind,name,controller:kind==='pc'?'human':kind==='place'?'none':'engine',primary_pc:Number(kind==='pc'),version:1,tombstone:0 };
            created.set('entity:'+row.id,{ id,kind:'entity',entity });
            operations.push({ kind:'entity.create',entity:id,entityKind:kind,name,aliases,controller:entity.controller,primaryPc:kind==='pc',compatibilityAlias:row.id });
            if(kind==='npc' && onStageIds!==undefined) {
                if(!Array.isArray(onStageIds)) fail('invalid-on-stage-write');
                const ordinal=onStageIds.indexOf(row.id);
                operations.push({ kind:'presence.set',entity:id,place:null,feature:null,onStage:ordinal>=0,onStageOrder:ordinal>=0?ordinal:null,expectedVersion:null });
                created.get('entity:'+row.id).presence={ place:null,feature:null,on_stage:Number(ordinal>=0),on_stage_order:ordinal>=0?ordinal:null,version:1 };
            }
            if(['pc','npc'].includes(kind) && row.condition!==undefined) operations.push({ kind:'condition.add',entity:id,code:'legacy-condition',value:row.condition,expectedVersion:null });
            if(kind==='enemy') {
                for(const [resource,a,b] of [['hp','currentHp','maxHp'],['barrier','currentBarrier','maxBarrier']]) if(row[a]!==undefined || row[b]!==undefined) operations.push({ kind:'health.set',entity:id,resource,current:row[a],maximum:row[b],expectedVersion:null });
                if(row.conditions!==undefined) {
                    if(!Array.isArray(row.conditions) || new Set(row.conditions).size!==row.conditions.length) fail('invalid-shared-conditions');
                    row.conditions.forEach((code,ordinal)=>operations.push({ kind:'condition.add',entity:id,code,value:code,ordinal,expectedVersion:null }));
                }
            }
            return { compatibilityRef:row.id,...strip(row,kind==='enemy'?ENEMY_CORE_FIELDS:kind==='place'?['id','name','aliases']:[...IDENTITY_FIELDS,'condition']) };
        });
        for(const row of before) if(!after.some(value=>value.id===row.id)) {
            const entity=read.resolve(row.id,'entity'); operations.push({ kind:'entity.retire',entity,expectedVersion:read.identity(entity).version });
        }
        return remainders;
    }
    function adoptPlayerInventory(before,after) {
        const holder=read.player();
        for(const row of before) {
            if(!after.some(value=>value.id===row.id)) continue;
            const item=read.resolve(row.id,'item'),record=read.item(item),owner=db.prepare('SELECT o.holder_kind,e.kind FROM item_ownership o JOIN entities e ON e.campaign=o.campaign AND e.id=o.holder WHERE o.campaign=? AND o.item=? AND o.end_commit IS NULL').get(campaign,item);
            if(owner?.holder_kind!=='campaign-container' || owner.kind!=='container') fail('ambiguous-player-inventory-transfer');
            operations.push({ kind:'inventory.transfer',item,holder,holderKind:'entity',expectedVersion:record.version });
            itemVersions.set(item,record.version+1);
        }
    }
    function itemRows(before,after) {
        if(!Array.isArray(before) || !Array.isArray(after) || new Set(after.map(row=>row?.id)).size!==after.length) fail('ambiguous-inventory-write');
        const remainders=after.map(row=>{
            const original=before.find(value=>value.id===row.id);
            if(original) { const plan=prepareInventoryFieldWrite({ before:[original],after:[row],read }); operations.push(...plan.operations); return plan.remainders[0]; }
            newAlias(row.id,'item');
            if(row.holderId!==undefined || row.ownerId!==undefined || row.entityId!==undefined) fail('inventory-holder-requires-transfer-command');
            let holder,holderKind='entity';
            try { holder=read.player(); } catch(error) { if(error.code!=='explicit-player-required') throw error; }
            if(!holder) {
                const containers=db.prepare("SELECT id FROM entities WHERE campaign=? AND kind='container' AND tombstone=0 LIMIT 2").all(campaign),pending=[...created.values()].find(value=>value.entity?.kind==='container');
                if(containers.length>1) fail('ambiguous-campaign-inventory-holder');
                holder=containers[0]?.id ?? pending?.id;
                if(!holder) { holder=allocate('entity'); created.set('collection:inventory',{ id:holder,kind:'entity',entity:{ id:holder,kind:'container',version:1 } }); operations.push({ kind:'entity.create',entity:holder,entityKind:'container',name:'',controller:'none',primaryPc:false,aliases:[] }); }
                holderKind='campaign-container';
            }
            const item=allocate('item'); created.set('item:'+row.id,{ id:item,kind:'item' });
            operations.push({ kind:'item.create',item,label:row.name,quantity:row.qty,category:row.category ?? null,equipped:row.equipped ?? null,status:row.status ?? null,compartment:row.locationTag ?? null,holder,holderKind,compatibilityAlias:row.id });
            return { compatibilityRef:row.id,...strip(row,ITEM_FIELDS) };
        });
        for(const row of before) if(!after.some(value=>value.id===row.id)) { const item=read.resolve(row.id,'item'); operations.push({ kind:'item.retire',item,expectedVersion:read.item(item).version }); }
        return remainders;
    }
    return { read,operations,entityRows,itemRows,adoptPlayerInventory };
}

import { IdentityRepository } from '../../repositories/live/IdentityRepository.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach,it,expect } from 'vitest';
import { enemyData } from '../../../public/bundled-mods/enemies/index.js';
import { captureSnapshot } from '../../services/campaignMigration/snapshot.js';
import { openLiveCampaignDb,liveTransaction } from '../../db/liveCampaignDb.js';
import { importCanonicalSnapshot } from '../../services/canonicalAdoption/import.js';
import { CoreSplitRepository } from '../../repositories/live/CoreSplitRepository.js';
import { coreFieldReadCapability } from '../../repositories/live/CoreFieldReadRepository.js';
import { HealthRepository } from '../../repositories/live/HealthRepository.js';
import { PresenceRepository } from '../../repositories/live/PresenceRepository.js';
import { createWorldMapRuntime } from '../../../public/bundled-mods/worldmap/runtime.js';
import { departMultiHop,advance,mergeUpserts } from '../../../src/services/turn/travelState';
import { prepareEntityFieldWrite,prepareInventoryFieldWrite,preparePresenceFieldWrite,preparePlayerFieldWrite } from '../../services/canonicalAuthority/coreFieldAdapter.js';
import { CampaignRepository } from '../../repositories/live/CampaignRepository.js';
import { AuthorityRepository } from '../../repositories/live/AuthorityRepository.js';
import { createMutationService } from '../../services/canonicalAuthority/mutationService.js';
import { LiveProjectionRepository } from '../../repositories/live/LiveProjectionRepository.js';

const roots=[],handles=[];
afterEach(()=>{ for (const db of handles.splice(0)) if (db.open) db.close(); for (const root of roots.splice(0)) { if (path.dirname(path.resolve(root))!==path.resolve(os.tmpdir()) || !path.basename(root).startsWith('phase4-field-parity-')) throw new Error('unsafe-test-cleanup'); fs.rmSync(root,{ recursive:true,force:true }); } });
function fixture(enemy=[]) {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'phase4-field-parity-')); roots.push(root);
    const dataRoot=path.join(root,'data'),directory=path.join(dataRoot,'campaigns'); fs.mkdirSync(directory,{ recursive:true });
    const write=(suffix,value)=>fs.writeFileSync(path.join(directory,'source'+suffix),JSON.stringify(value));
    const state={ context:{ playerCharacter:{ id:'pc',name:'Player',aliases:'P',condition:'healthy',goals:'remain legacy' },characterProfileData:{ name:'Player',hp:{ current:10,max:10 },mp:{ current:4,max:5 },stats:{ PWR:3 } },currentPlaceId:'a',currentFeature:null,inventoryItems:[{ id:'coin',name:'Coin',qty:3,category:'currency',equipped:false,notes:'keep notes' }] },messages:[],onStageNpcIds:['npc'] };
    write('.json',{ id:'source',name:'Synthetic parity' }); write('.state.json',state);
    write('.npcs.json',[{ id:'npc',name:'Keeper',aliases:'Host',condition:'healthy',goals:'retain',region:'not a location binding' }]);
    write('.locations.json',[{ id:'a',name:'A',aliases:'',condition:'place description stays legacy',coordinates:{ x:500,y:500 } },{ id:'b',name:'B',aliases:'',coordinates:{ x:501,y:500 } }]);
    write('.mod-enemies-instances.json',enemy);
    captureSnapshot({ dataRoot,artifactRoot:path.join(root,'artifacts'),campaign:'source',artifactKey:'one',descriptorRoots:[path.resolve('public/bundled-mods')] });
    const snapshot=path.join(root,'artifacts/one/snapshot'),db=openLiveCampaignDb({ file:path.join(root,'candidate.sqlite'),mode:'create-candidate' }); handles.push(db);
    const imported=importCanonicalSnapshot({ db,snapshot }),read=coreFieldReadCapability(db,imported.campaign),codec=new CoreSplitRepository(db,imported.campaign);
    return { root,directory,db,imported,read,codec,state };
}
it('splits the real bundled enemy damage result into host health commands and tactical remainders',async()=>{
    const tables=new Map(['compendium','instances','encounters','resolutions'].map(name=>[name,[]])),ctx={ table:{ read:async name=>tables.get(name),write:async(name,value)=>tables.set(name,value),subscribe:()=>()=>{} },data:{ campaignId:'synthetic' },log:()=>{} };
    await enemyData.hydrate(ctx);
    await enemyData.setEnemyCompendium(ctx,[{ id:'wolf',name:'Wolf',stats:[{ name:'hp',value:'10' },{ name:'barrier',value:'3' }] }]);
    await enemyData.spawnEnemyInstance(ctx,'wolf');
    await enemyData.setEnemyCombatConfig(ctx,{ enabled:true });
    const before=structuredClone(tables.get('instances')),f=fixture(before),sourceBytes=fs.readFileSync(path.join(f.directory,'source.mod-enemies-instances.json'));
    await enemyData.applyEnemyDamage(ctx,before[0].id,5,'physical');
    const after=tables.get('instances')[0],plan=prepareEntityFieldWrite({ kind:'enemy',before:before[0],after,read:f.read });
    expect(plan.operations.map(operation=>operation.kind)).toEqual(['health.set','health.set']);
    expect(plan.operations.map(operation=>[operation.resource,operation.current])).toEqual([['hp',8],['barrier',0]]);
    expect(['currentHp','maxHp','currentBarrier','maxBarrier','conditions','displayName','id'].every(key=>!Object.hasOwn(plan.remainder,key))).toBe(true);
    liveTransaction(f.db,()=>{ const health=new HealthRepository(f.db,f.imported.campaign); for (const operation of plan.operations) health.put(operation); });
    const remainders=structuredClone(f.imported.remainders); remainders['mod-enemies-instances'][0]=plan.remainder;
    expect(f.codec.join(remainders)['mod-enemies-instances'][0]).toEqual(after);
    expect(fs.readFileSync(path.join(f.directory,'source.mod-enemies-instances.json'))).toEqual(sourceBytes);
    expect(f.db.prepare('SELECT sum(first_write) n FROM domain_authority').get().n).toBe(0);
});
it('prepares NPC identity/condition edits without migrating goals or interpreting region as presence',()=>{
    const f=fixture(),before=f.codec.join(f.imported.remainders).npcs[0],after={ ...before,name:'Renamed Keeper',condition:'wounded',goals:'updated legacy goal' };
    const plan=prepareEntityFieldWrite({ kind:'npc',before,after,read:f.read });
    expect(plan.operations.map(operation=>operation.kind)).toEqual(['entity.update-identity','condition.add']);
    expect(plan.remainder).toEqual({ compatibilityRef:'npc',goals:'updated legacy goal',region:'not a location binding' });
    expect(f.read.presence(f.read.resolve('npc','entity')).place).toBeNull();
    expect(()=>prepareEntityFieldWrite({ kind:'npc',before,after:{ ...after,isPC:true },read:f.read })).toThrow('control-change-requires-explicit-command');
});
it('prepares inventory row edits with exact versions and retains notes independently',()=>{
    const f=fixture(),before=f.state.context.inventoryItems,after=[{ ...before[0],qty:2,equipped:true,notes:'new note' }],plan=prepareInventoryFieldWrite({ before,after,read:f.read });
    expect(plan.operations[0]).toMatchObject({ kind:'item.update',quantity:2,equipped:true,expectedVersion:1 });
    expect(plan.remainders).toEqual([{ compatibilityRef:'coin',notes:'new note' }]);
    expect(()=>prepareInventoryFieldWrite({ before,after:[...after,{ id:'new',name:'New',qty:1 }],read:f.read })).toThrow('inventory-create-remove-requires-command');
    expect(()=>prepareInventoryFieldWrite({ before,after:[{ ...after[0],holderId:'someone' }],read:f.read })).toThrow('inventory-holder-requires-transfer-command');
});
it('splits only current presence and explicit on-stage state from a movement/context patch',()=>{
    const f=fixture(),after={ ...f.state.context,currentPlaceId:'b',currentFeature:'gate',worldDay:2,travel:{ retained:'geometry' } };
    const operations=preparePresenceFieldWrite({ before:f.state.context,after,beforeOnStage:['npc'],afterOnStage:[],read:f.read });
    expect(operations).toHaveLength(3);
    expect(operations[0]).toMatchObject({ kind:'presence.set',entity:f.read.player(),place:f.read.resolve('b','entity'),feature:'gate',expectedVersion:1 });
    expect(operations[1]).toEqual({ kind:'presence.stage-known' });
    expect(operations[2]).toMatchObject({ onStage:false,onStageOrder:null });
    expect(operations.every(operation=>!Object.hasOwn(operation,'travel') && !Object.hasOwn(operation,'worldDay'))).toBe(true);
    expect(()=>preparePresenceFieldWrite({ before:f.state.context,after:{ ...after,currentPlaceId:'unknown' },read:f.read })).toThrow('ambiguous-core-compatibility-alias');
    expect(f.imported.remainders.locations[0].condition).toBe('place description stays legacy');
    expect(f.imported.remainders.state.context.characterProfileData).toEqual({ mp:{ current:4,max:5 },stats:{ PWR:3 } });
});
it('routes the real worldmap solver and arrival calculation through the same presence adapter without migrating geometry',async()=>{
    const f=fixture(),inputs={ now:1700000000000,worldSeed:'phase4-parity-world',journeyId:'journey-one',transitIds:['transit-one','transit-two'] },tables={ settings:{ worldSeed:inputs.worldSeed,climateGradient:0.5 } },state={ context:{ ...structuredClone(f.state.context),worldDay:1,travel:null,travelMode:'flying' },ledger:['a','b'].map((id,index)=>({ id,name:id.toUpperCase(),aliases:'',kind:'place',coordinates:{ x:500+index*20,y:500 },features:[],connections:[{ toId:id==='a'?'b':'a',band:'regional' }],description:'',knowledge:'known' })) };
    const view=()=>({ data:{ campaignId:'source',context:structuredClone(state.context),location:{ ...structuredClone(state.context),ledger:structuredClone(state.ledger) },loreChunks:[] },refresh:async()=>view(),table:{ read:async name=>structuredClone(tables[name] ?? null),write:async(name,value)=>{ tables[name]=structuredClone(value); },subscribe:()=>()=>{} },write:{ updateContext:patch=>Object.assign(state.context,structuredClone(patch)),setLocationLedger:rows=>{ state.ledger=structuredClone(rows); } },subscribe:()=>()=>{},events:{ on:()=>()=>{},emit:()=>{} },log:()=>{} });
    const runtime=createWorldMapRuntime({ inputs }); await runtime.hydrate(view());
    const hops=await runtime.storyRoute(view(),{ campaignId:'source',fromId:'a',toId:'b',worldDay:1,mode:'flying',expiresAt:inputs.now+8000 });
    expect(hops?.length).toBeGreaterThan(0);
    let nextId=0;
    const departure=departMultiHop({ fromId:'a',toId:'b',mode:'flying',hops,ledger:state.ledger,currentWorldDay:1,recorded:{ now:inputs.now,newId:()=>inputs.transitIds[nextId++] } });
    if (departure.ledgerUpsert) state.ledger=mergeUpserts(state.ledger,departure.ledgerUpsert);
    Object.assign(state.context,departure.contextPatch);
    let days=0;
    while (state.context.travel) { if (++days>100) throw new Error('arrival-fixture-did-not-complete'); Object.assign(state.context,advance(state.context.travel,state.context.worldDay).contextPatch); }
    await runtime.movementConsequences(view()); await runtime.drain();
    const geometry=structuredClone(tables),operations=preparePresenceFieldWrite({ before:f.state.context,after:state.context,read:f.read });
    expect(operations).toHaveLength(1);
    liveTransaction(f.db,()=>new PresenceRepository(f.db,f.imported.campaign).put(operations[0]));
    expect(f.codec.join(f.imported.remainders).state.context.currentPlaceId).toBe('b');
    expect(tables).toEqual(geometry);
    expect(operations[0]).toMatchObject({ place:f.read.resolve('b','entity') });
    expect(operations[0]).not.toHaveProperty('worldDay'); expect(operations[0]).not.toHaveProperty('travel');
    expect(f.db.prepare('SELECT sum(first_write) n FROM domain_authority').get().n).toBe(0);
});
it('executes the field adapters through the single atomic command service and rejects stale edits',()=>{
    const f=fixture(),allocator=new CampaignRepository(f.db),authority=new AuthorityRepository(f.db,f.imported.campaign);
    liveTransaction(f.db,()=>{ authority.transition('verify',{ sourceDigest:'source',proofDigest:'verified' }); authority.transition('prepare-cutover',{ sourceDigest:'source' }); authority.transition('commit-cutover',{ sourceDigest:'source',nextEpoch:2 }); authority.openReadiness({ status:'verified',artifactDigest:'artifact',controlGeneration:3,head:1 }); });
    const service=createMutationService({ db:f.db,authorize:()=>true }),binding=allocator.binding();
    const command=operation=>{
        const domain=operation.kind.startsWith('entity.')?'identity-control':operation.kind.startsWith('item.')?'inventory':operation.kind.startsWith('presence.')?'presence-location':'health-conditions',owner={ 'identity-control':'sqlite.identity',inventory:'sqlite.inventory','presence-location':'sqlite.presence','health-conditions':'sqlite.health' }[domain],key=operation.kind.startsWith('condition.')?operation.entity+':'+operation.code:operation.item ?? operation.entity;
        return { campaignId:f.imported.campaign,commandId:liveTransaction(f.db,()=>allocator.allocate('command',f.imported.campaign)),kind:operation.kind,domainId:domain,provenance:{ origin:'current-user-action',writerId:'host.manual' },expectedOwner:owner,expectedFormatEpoch:2,expectedVersion:operation.expectedVersion===null?{ mode:'create-if-absent' }:{ mode:'exact',version:`row-v1:${key}:${operation.expectedVersion}` },idempotency:{ mode:'command-id' },payload:operation };
    };
    const before=f.codec.join(f.imported.remainders).npcs[0],after={ ...before,name:'Renamed Keeper',aliases:'New Host',condition:'wounded' },plan=prepareEntityFieldWrite({ kind:'npc',before,after,read:f.read });
    for (const operation of plan.operations) {
        const request=command(operation),result=service.apply(request,binding);
        expect(result.status).toBe('accepted'); expect(service.apply(request,binding).status).toBe('duplicate');
        expect(()=>service.apply(command(operation),binding)).toThrow('version-conflict');
    }
    const remainders=structuredClone(f.imported.remainders); remainders.npcs[0]=plan.remainder;
    expect(f.codec.join(remainders).npcs[0]).toEqual(after);
    const itemPlan=prepareInventoryFieldWrite({ before:f.state.context.inventoryItems,after:[{ ...f.state.context.inventoryItems[0],qty:2,equipped:true }],read:f.read });
    service.apply(command(itemPlan.operations[0]),binding);
    expect(f.codec.join(remainders).state.context.inventoryItems[0]).toMatchObject({ qty:2,equipped:true,notes:'keep notes' });
    const projected=new LiveProjectionRepository(f.db,f.imported.campaign).project(remainders);
    expect(projected.npcs[0]).toMatchObject(after);
    expect(projected.state.context.inventoryItems[0]).toMatchObject({ qty:2,equipped:true,notes:'keep notes' });
    const entity=f.read.resolve('npc','entity'),previous=f.read.conditions(entity).find(row=>row.code==='legacy-condition');
    service.apply(command({ kind:'condition.remove',entity,code:'legacy-condition',expectedVersion:previous.version }),binding);
    expect(f.read.conditions(entity)).toEqual([]);
    expect(f.db.prepare('SELECT count(*) n FROM conditions WHERE ended_commit IS NOT NULL').get().n).toBe(2);
    expect(f.db.prepare('SELECT sum(first_write) n FROM domain_authority').get().n).toBe(6);
    expect(()=>liveTransaction(f.db,()=>authority.transition('rollback',{ sourceDigest:'source',nextEpoch:3 }))).toThrow('rollback-prohibited');
});
it('splits PC profile HP and identity while retaining MP/stats and blocking conflicting mirrors',()=>{
    const f=fixture(),before=f.state.context,after={ ...before,playerCharacter:{ ...before.playerCharacter,name:'Renamed Player',condition:'wounded' },characterProfileData:{ ...before.characterProfileData,name:'Renamed Player',hp:{ current:8,max:10 },mp:{ current:3,max:5 } } };
    const plan=preparePlayerFieldWrite({ before,after,read:f.read });
    expect(plan.operations.map(row=>row.kind)).toEqual(['entity.update-identity','condition.add','health.set']);
    expect(plan.operations.at(-1)).toMatchObject({ entity:f.read.player(),resource:'hp',current:8,maximum:10,expectedVersion:1 });
    expect(plan.playerRemainder).toEqual({ compatibilityRef:'pc',goals:'remain legacy' });
    expect(plan.profileRemainder).toEqual({ mp:{ current:3,max:5 },stats:{ PWR:3 } });
    expect(()=>preparePlayerFieldWrite({ before,after:{ ...after,characterProfileData:{ ...after.characterProfileData,name:'Other' } },read:f.read })).toThrow('conflicting-player-name-mirror');
    expect(()=>preparePlayerFieldWrite({ before,after:{ ...after,playerCharacter:null },read:f.read })).toThrow('player-create-remove-requires-command');
});

it('preserves the approved empty-string alias encoding while applying an explicit identity rename',()=>{
    const f=fixture(),identity=new IdentityRepository(f.db,f.imported.campaign,new CampaignRepository(f.db)),entity=f.read.resolve('npc','entity');
    liveTransaction(f.db,()=>identity.update({ entity,name:'Renamed keeper',aliases:[''],expectedVersion:1 }));
    const remainder=structuredClone(f.imported.remainders); expect(f.codec.join(remainder).npcs[0]).toMatchObject({ name:'Renamed keeper',aliases:'',goals:'retain' });
    expect(f.db.prepare('SELECT alias FROM entity_aliases WHERE entity=?').get(entity).alias).toBe('');
    expect(identity.get(entity).name).toBe('Renamed keeper');
});

import { expect,it } from 'vitest';
import { createStableId,createCompatibilityReferences,ROOT_CAMPAIGN_SCOPE } from '../identity';
import { isCoreChange } from '../canonicalCore';
import type { CoreChange } from '../canonicalCore';

const campaign=createStableId({ kind:'campaign',campaign:ROOT_CAMPAIGN_SCOPE,namespace:'test',key:'core-shapes' });
const id=<K extends string>(kind:K)=>createStableId({ kind,campaign,namespace:'test',key:kind });
const entity=id('entity'),item=id('item'),turn=id('turn'),revision=id('revision');
const operations:CoreChange[]=[
    { kind:'entity.create',entity,entityKind:'npc',name:'Keeper',aliases:[],controller:'engine',primaryPc:false },
    { kind:'entity.update-identity',entity,name:'Keeper',aliases:[],expectedVersion:1 },
    { kind:'entity.set-control',entity,controller:'human',expectedVersion:1 },
    { kind:'entity.retire',entity,expectedVersion:1 },
    { kind:'presence.stage-known' },
    { kind:'presence.set',entity,place:null,feature:null,onStage:true,onStageOrder:0,expectedVersion:null },
    { kind:'health.set',entity,resource:'hp',current:1,maximum:2,expectedVersion:null },
    { kind:'condition.add',entity,code:'legacy-condition',value:'healthy',ordinal:0,expectedVersion:null },
    { kind:'condition.remove',entity,code:'legacy-condition',expectedVersion:1 },
    { kind:'item.create',item,label:'Coin',quantity:0,holder:entity,holderKind:'entity',equipped:null },
    { kind:'item.update',item,label:'Coin',quantity:1,equipped:false,category:null,status:null,compartment:null,expectedVersion:1 },
    { kind:'item.retire',item,expectedVersion:1 },
    { kind:'inventory.consume',item,quantity:1,expectedVersion:1 },
    { kind:'inventory.equip',item,equipped:true,expectedVersion:1 },
    { kind:'inventory.transfer',item,holder:entity,holderKind:'campaign-container',expectedVersion:1 },
    { kind:'story.maintain',turn,expectedRevision:revision,text:' Exact wording.\n',userText:'Wait.' },
    { kind:'story.remove',turn,expectedRevision:revision },
    { kind:'draft.visible',setId:id('draft'),attemptId:id('generation-attempt'),text:'Retained visible fragment.',expectedVersion:'draft-v1:opaque:1' },
];
for(const operation of operations) it(`closes the ${operation.kind} payload without granting host authorization`,()=>{
    expect(isCoreChange(operation)).toBe(true);
    expect(isCoreChange({ ...operation,unexpectedCriticalField:'must reject' })).toBe(false);
});
it('rejects compatibility/wrong-kind IDs, missing versions, nonfinite resources and foreign field types',()=>{
    const legacy=createCompatibilityReferences({ kind:'entity',campaign:'legacy',namespace:'test',family:'test',version:'1',scope:{ mode:'compatibility' } },['actor'])[0];
    for(const value of [
        { ...operations[1],entity:legacy },{ ...operations[1],entity:item },{ ...operations[1],expectedVersion:undefined },
        { ...operations[2],controller:'provider' },{ ...operations[5],onStage:'yes' },{ ...operations[5],onStageOrder:-1 },
        { ...operations[6],resource:'mp' },{ ...operations[6],current:NaN },{ ...operations[6],current:3 },
        { ...operations[9],holder:item },{ ...operations[9],category:42 },{ ...operations[9],quantity:Infinity },
        { ...operations[12],quantity:0 },{ ...operations[13],equipped:'true' },{ ...operations[15],expectedRevision:entity },
        Object.create(operations[0]),null,[],undefined,
    ]) expect(isCoreChange(value)).toBe(false);
});

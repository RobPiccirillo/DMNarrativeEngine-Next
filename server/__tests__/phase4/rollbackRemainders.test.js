import { expect,it } from 'vitest';
import { mergeRollbackRemainders } from '../../services/canonicalAuthority/rollbackRemainders.js';

function fixture() {
    const frozen={ state:{ context:{ playerCharacter:{ id:'pc',name:'Player',condition:'healthy',notes:'old PC note' },characterProfileData:{ name:'Player',hp:{ current:8,max:10,display:'old' },mp:3 },currentPlaceId:'inn',currentFeature:'entry',inventoryItems:[{ id:'coin',name:'Coin',qty:2,notes:'old item note' }],inventory:'- 2x Coin',worldDay:1 },inventoryItems:[{ id:'coin',name:'Coin',qty:2,notes:'old item note' }],onStageNpcIds:['a'],messages:[{ id:'u',role:'user',content:'Go.',timestamp:1 },{ id:'s',role:'assistant',content:'Exact Story.\n',sceneId:'001',acceptanceBinding:{ hash:'original' },timestamp:2 }] },npcs:[{ id:'a',name:'Same',condition:'healthy',goals:'old a' },{ id:'b',name:'Same',condition:'tired',goals:'old b' }],locations:[{ id:'inn',name:'Inn',description:'old place' }],'mod-enemies-instances':[{ id:'enemy',displayName:'Enemy',currentHp:6,maxHp:8,conditions:['wounded'],position:1 }],'archive.index':[{ sceneId:'001',contentHash:'original',notes:'old' }] };
    const remainders={ state:{ context:{ playerCharacter:{ notes:'latest PC note' },characterProfileData:{ hp:{ display:'latest' },mp:9 },inventoryRemainders:[{ compatibilityRef:'coin',notes:'latest item note' }],worldDay:4 },messages:[{ compatibilityRef:'u',timestamp:3 },{ compatibilityRef:'s',timestamp:4,favorite:true },{ id:'ooc',role:'ooc',content:'Latest note.' }] },npcs:[{ compatibilityRef:'b',goals:'latest b' },{ compatibilityRef:'a',goals:'latest a' }],locations:[{ compatibilityRef:'inn',description:'latest place' }],'mod-enemies-instances':[{ compatibilityRef:'enemy',position:2 }],'archive.index':[{ compatibilityRef:'001',notes:'latest' }],lore:[{ text:'Latest lore' }] };
    return { frozen,remainders };
}
it('restores every critical value from sealed legacy fields while retaining current noncore edits and explicit aliases',()=>{
    const { frozen,remainders }=fixture(),before=JSON.stringify(frozen),residualBefore=JSON.stringify(remainders),joined=mergeRollbackRemainders(frozen,remainders);
    expect(joined.state.context).toMatchObject({ playerCharacter:{ id:'pc',name:'Player',condition:'healthy',notes:'latest PC note' },characterProfileData:{ name:'Player',hp:{ current:8,max:10,display:'latest' },mp:9 },inventoryItems:[{ id:'coin',name:'Coin',qty:2,notes:'latest item note' }],currentPlaceId:'inn',currentFeature:'entry',worldDay:4 });
    expect(joined.state.onStageNpcIds).toEqual(['a']); expect(joined.state.inventoryItems).toEqual(joined.state.context.inventoryItems);
    expect(joined.state.messages).toEqual([{ ...frozen.state.messages[0],timestamp:3 },{ ...frozen.state.messages[1],timestamp:4,favorite:true },{ id:'ooc',role:'ooc',content:'Latest note.' }]);
    expect(joined.npcs).toEqual([{ id:'b',name:'Same',condition:'tired',goals:'latest b' },{ id:'a',name:'Same',condition:'healthy',goals:'latest a' }]);
    expect(joined['mod-enemies-instances'][0]).toEqual({ ...frozen['mod-enemies-instances'][0],position:2 });
    expect(joined.locations[0].description).toBe('latest place'); expect(joined['archive.index']).toEqual([{ sceneId:'001',contentHash:'original',notes:'latest' }]); expect(joined.lore).toEqual(remainders.lore);
    expect(JSON.stringify(frozen)).toBe(before); expect(JSON.stringify(remainders)).toBe(residualBefore); expect(JSON.stringify(joined)).not.toContain('compatibilityRef');
});
it('blocks adopted overlap, lost owned messages and ambiguous or missing remainder identities',()=>{
    for(const mutate of [r=>{ r.state.context.currentPlaceId='forged'; },r=>{ r.npcs[0].name='forged'; },r=>{ r.state.context.inventoryRemainders[0].qty=99; }]) {
        const f=fixture(); mutate(f.remainders); expect(()=>mergeRollbackRemainders(f.frozen,f.remainders)).toThrow('legacy-effect-overlaps-core');
    }
    for(const mutate of [r=>{ r.npcs.pop(); },r=>{ r.npcs[0].compatibilityRef='a'; }]) {
        const f=fixture(); mutate(f.remainders); expect(()=>mergeRollbackRemainders(f.frozen,f.remainders)).toThrow('rollback-remainder-identity-conflict');
    }
    const f=fixture(); f.remainders.state.messages=f.remainders.state.messages.filter(row=>row.compatibilityRef!=='s'); expect(()=>mergeRollbackRemainders(f.frozen,f.remainders)).toThrow('rollback-owned-message-missing');
});

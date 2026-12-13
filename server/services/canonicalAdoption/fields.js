export const IDENTITY_FIELDS = Object.freeze(['id','name','aliases','isPC']);
export const ITEM_FIELDS = Object.freeze(['id','name','qty','category','equipped','status','locationTag']);
export const ENEMY_CORE_FIELDS = Object.freeze(['id','displayName','aliases','currentHp','maxHp','currentBarrier','maxBarrier','conditions']);
export function sourceAliases(value) { return value===undefined?[]:typeof value==='string'?[value]:value; }
export function strip(record,fields) { return Object.fromEntries(Object.entries(record).filter(([key])=>!fields.includes(key))); }
/** Only current/max are adopted from the mixed PC HP object. */
export function healthProfileRemainder(profile) {
    const remainder=strip(profile,['hp']);
    if(profile.hp && typeof profile.hp==='object' && !Array.isArray(profile.hp)) {
        const extras=strip(profile.hp,['current','max']);
        if(Object.keys(extras).length) remainder.hp=extras;
    }
    return remainder;
}

export const legacyInventoryLines = items => items.map(item=>`- ${item.qty>1?`${item.qty}x `:''}${item.name}`).join('\n');

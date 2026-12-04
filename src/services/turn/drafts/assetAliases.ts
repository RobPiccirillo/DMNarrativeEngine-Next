import { ASSET_BASE,API_BASE } from '../../../lib/apiBase';

export function transferredAssetUrl(value: string, aliases: Readonly<Record<string, string>>): string {
    const alias = (key: string): string | undefined => Object.hasOwn(aliases, key) && typeof aliases[key] === 'string' ? aliases[key] : undefined;
    const local = value.replace(/^http:\/\/(?:localhost|127\.0\.0\.1):3001(?=\/assets\/)/i, '');
    let next = alias(value) ?? alias(local);
    if (!next) return value;
    const seen = new Set<string>();
    while (alias(next) && alias(next) !== next) {
        if (seen.has(next)) return value;
        seen.add(next); next = alias(next)!;
    }
    return next.startsWith('/assets/') ? ASSET_BASE + next : value;
}

export function canonicalAssetUrl(value:string,campaign:string,currentness:{ generation:string; nonce:string } | { storageToken:string }):string {
    const local=value.replace(/^http:\/\/(?:localhost|127\.0\.0\.1):3001(?=\/assets\/)/i,'');
    if(!/^\/assets\/(?:portraits\/|campaigns\/)/.test(local)) return value;
    const query=new URLSearchParams({ reference:local });
    if('storageToken' in currentness) query.set('storageToken',currentness.storageToken);
    else { query.set('generation',currentness.generation); query.set('nonce',currentness.nonce); }
    return `${API_BASE}/campaigns/${encodeURIComponent(campaign)}/assets?${query}`;
}

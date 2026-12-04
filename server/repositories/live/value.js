import { createHash } from 'node:crypto';

export function fail(code) { throw Object.assign(new Error(code), { code, statusCode: 409 }); }
export function canonical(value) {
    if (value === null || typeof value !== 'object') {
        if (typeof value==='string') encodeURIComponent(value);
        const encoded = JSON.stringify(value);
        if (encoded === undefined || typeof value === 'number' && (!Number.isFinite(value) || Object.is(value,-0))) fail('invalid-canonical-value');
        return encoded;
    }
    if (Array.isArray(value)) return '[' + Array.from(value, canonical).join(',') + ']';
    if (Object.getPrototypeOf(value)!==Object.prototype) fail('invalid-canonical-object');
    return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
}
export const hash = bytes => createHash('sha256').update(bytes).digest('hex');
export const digest = value => hash(canonical(value));
export const storyHash = text => 'story-visible-v1:sha256:' + hash(JSON.stringify({ schema: 'story-visible-v1', text }));
export const CORE_OWNERS = Object.freeze({ 'narrative-evidence': 'sqlite.canonical', 'draft-messages': 'sqlite.lifecycle', 'identity-control': 'sqlite.identity', 'presence-location': 'sqlite.presence', 'health-conditions': 'sqlite.health', inventory: 'sqlite.inventory' });
export const CORE_DOMAINS = Object.freeze(Object.keys(CORE_OWNERS));

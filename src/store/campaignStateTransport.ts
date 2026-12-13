import { inventoryLines } from '../utils/inventoryLines';
import type { InventoryItem } from '../types';
import { API_BASE } from '../lib/apiBase';
import { campaignSessionHeaders,registerCampaignSession,campaignSessionsEnabled,captureCampaignQueueAdmission } from './campaignSession';
import type { CampaignQueueAdmission } from './campaignSession';

export interface LegacyStateSaveToken {
    format: 'legacy-state-save-token-v1'; binding?: 'adopted-legacy-storage-v1'; campaignInstance: string; head: string; draftVersion: string; stateVersion: string; storageToken: string;
}
export interface CanonicalStateSaveToken {
    format: 'canonical-state-save-token-v1'; readOnlyProjections?: string[]; campaignId: string; storage: { incarnation: string; generation: string; nonce: string };
    head: string; draftVersion: string; stateVersion: string; coreVersion: string;
    campaignInstance?: never; storageToken?: never;
}
export type StateSaveToken = LegacyStateSaveToken | CanonicalStateSaveToken;
const scope = (token: StateSaveToken): string => token.format === 'legacy-state-save-token-v1'
    ? JSON.stringify([token.format, token.campaignInstance, token.storageToken])
    : JSON.stringify([token.format, token.campaignId, token.storage.incarnation, token.storage.generation, token.storage.nonce]);
export function canonicalStorageHeaders(id: string): Record<string, string> {
    const token = tokens.get(id);
    return { ...campaignSessionHeaders(id), ...(token?.format === 'canonical-state-save-token-v1' ? { 'X-Phase4-Storage': encodeURIComponent(JSON.stringify({ campaignId: token.campaignId, ...token.storage })) } : token?.storageToken.startsWith('adopted-legacy-storage-v1:') ? { 'X-Phase3-State-Token': encodeURIComponent(JSON.stringify(token)) } : {}) };
}
const tokens = new Map<string, StateSaveToken>();
const queuedAdmissions = new WeakMap<StateSaveToken, CampaignQueueAdmission>();
const tokenRevisions = new Map<string, number>();
const capturedRevisions = new WeakMap<StateSaveToken, number>();
const tokenKey = (token?: StateSaveToken): string => JSON.stringify(token ? [scope(token),token.head,token.draftVersion,token.stateVersion,token.format === 'canonical-state-save-token-v1' ? token.coreVersion : null] : null);
const pending = new Map<string, Promise<unknown>>();
const failures = new Map<string, unknown>();
const header = 'X-Phase3-State-Token';
const resourceWrites = new Map<string, Set<Promise<unknown>>>();
const resourceFailures = new Map<string, Map<string, unknown>>();
export function hasInFlightCampaignSaves(): boolean {
    return pending.size > 0 || resourceWrites.size > 0 || failures.size > 0 || [...resourceFailures.values()].some(errors => errors.size > 0);
}

export async function campaignResourceRequest(id: string, url: string, init?: RequestInit, captured = captureStateSaveToken(id)): Promise<Response> {
    if (!init?.method || ['GET', 'HEAD'].includes(init.method.toUpperCase())) {
        let readInit=init;
        if((captured?.format==='canonical-state-save-token-v1' || captured?.storageToken?.startsWith('adopted-legacy-storage-v1:')) && /\/archive\/(?:open|export)(?:\?|$)/.test(url)) {
            if(campaignSessionsEnabled()) await registerCampaignSession(id);
            const headers=new Headers(init?.headers);
            for(const [key,value] of Object.entries(campaignSessionHeaders(id))) headers.set(key,value);
            readInit={ ...init,headers };
        }
        const response = await (readInit === undefined ? fetch(url) : fetch(url, readInit));
        if (response.status === 409) {
            const value = await (response.clone?.() ?? response).json?.().catch(() => ({})) ?? {};
            throw new Error(value.code ?? value.error ?? 'campaign-authority-read-blocked');
        }
        readStateSaveToken(id, response); return response;
    }
    const tracked = !/\/backups?(?:\/|$)|semantic-candidates|\/search(?:\?|$)|reindex|\/embeddings/.test(url);
    const key = `${init.method}:${url}`;
    const work = (async () => {
        if (campaignSessionsEnabled()) await registerCampaignSession(id);
        const sessionHeaders = campaignSessionHeaders(id, captured ? queuedAdmissions.get(captured) : undefined);
        const headers = captured || Object.keys(sessionHeaders).length ? new Headers(init.headers) : init.headers;
        for (const [key, value] of Object.entries(sessionHeaders)) (headers as Headers).set(key, value);
        if (captured) (headers as Headers).set(header, encodeURIComponent(JSON.stringify(captured)));
        if (captured?.format === 'canonical-state-save-token-v1') (headers as Headers).set('X-Campaign-Operation-Id', crypto.randomUUID());
        let target = url, request = init;
        if ((captured?.format === 'canonical-state-save-token-v1' || captured?.storageToken?.startsWith('adopted-legacy-storage-v1:')) && init.method?.toUpperCase() === 'PUT') {
            const suffix = url.split('?')[0].split(`/campaigns/${id}/`)[1];
            const family = suffix === 'npcs' || suffix === 'locations' ? suffix : suffix === 'mod-tables/mod.enemies.instances' ? 'mod-enemies-instances' : undefined;
            if (family) {
                if (typeof init.body !== 'string') throw new Error('checked-collection-json-required');
                target = `${API_BASE}/campaigns/${id}/core/collections/${family}`;
                request = { ...init, method: 'POST', body: JSON.stringify({ requestId: crypto.randomUUID(), value: JSON.parse(init.body) }) };
            }
        }
        const response = await fetch(target, { ...request, headers });
        if (!response.ok) {
            const value = await (response.clone?.() ?? response).json?.().catch(() => ({})) ?? {};
            throw new Error(value.code ?? value.error ?? `Campaign write failed: HTTP ${response.status}`);
        }
        readStateSaveToken(id, response);
        if (tracked) resourceFailures.get(id)?.delete(key);
        return response;
    })();
    const writes = resourceWrites.get(id) ?? new Set();
    if (tracked) { resourceWrites.set(id, writes); writes.add(work); }
    try { return await work; }
    catch (error) {
        if (tracked) { const errors = resourceFailures.get(id) ?? new Map(); resourceFailures.set(id, errors); errors.set(key, error); }
        throw error;
    } finally {
        if (tracked) { writes.delete(work); if (!writes.size && resourceWrites.get(id) === writes) resourceWrites.delete(id); }
    }
}

export function rememberStateSaveToken(id: string, token?: StateSaveToken | null): void {
    if (tokenKey(tokens.get(id)) !== tokenKey(token ?? undefined)) tokenRevisions.set(id, (tokenRevisions.get(id) ?? 0) + 1);
    if (token) tokens.set(id, structuredClone(token)); else tokens.delete(id);
}
export function captureStateSaveToken(id: string): StateSaveToken | undefined {
    const token = tokens.get(id); if (!token) return undefined;
    const captured = structuredClone(token); capturedRevisions.set(captured, tokenRevisions.get(id) ?? 0); return captured;
}
export function captureQueuedStateSaveToken(id: string): StateSaveToken | undefined {
    const admission = captureCampaignQueueAdmission(id), token = captureStateSaveToken(id);
    if (token && admission) queuedAdmissions.set(token, admission);
    return token;
}
export function readStateSaveToken(id: string, response: Response): void {
    const value = response.headers?.get?.(header);
    if (value) rememberStateSaveToken(id, JSON.parse(decodeURIComponent(value)));
}
function readOwnSaveToken(id: string, response: Response, expected?: StateSaveToken): void {
    const value = response.headers?.get?.(header); if (!value) return;
    const next = JSON.parse(decodeURIComponent(value)) as StateSaveToken;
    if (tokenKey(tokens.get(id)) !== tokenKey(expected) && tokenKey(tokens.get(id)) !== tokenKey(next)) throw new Error('managed-state-currentness-moved');
    // Only this causally serialized save may advance without invalidating queued
    // captures. Reads and other resource operations always rotate the revision.
    tokens.set(id, structuredClone(next));
}
export async function drainStateSaves(id: string): Promise<void> {
    await Promise.all([...(resourceWrites.get(id) ?? []), ...(pending.has(id) ? [pending.get(id)!] : [])]);
    if (failures.has(id)) throw failures.get(id);
    const failure = resourceFailures.get(id)?.values().next().value;
    if (failure) throw failure;
}

export function putCampaignState(id: string, state: unknown, captured = captureStateSaveToken(id)): Promise<void> {
    const input = state as { messages?: Record<string, unknown>[]; context?: Record<string, unknown>; playerCreationTemplate?: unknown };
    const value = { ...input, ...(Array.isArray(input.messages) ? { messages: input.messages.map(message => {
        const next = { ...message }; delete next.debugPayload; delete next.precontext; delete next.retryable; return next;
    }) } : {}) };
    const checked = captured?.format === 'canonical-state-save-token-v1' || captured?.storageToken?.startsWith('adopted-legacy-storage-v1:');
    if (checked && input.context) {
        const context = { ...input.context };
        if(captured?.format==='canonical-state-save-token-v1' && captured.readOnlyProjections?.includes('inventory')) {
            if(context.inventory && context.inventory!==inventoryLines((context.inventoryItems ?? []) as InventoryItem[])) { const error=new Error('read-only-inventory-projection'); failures.set(id,error); return Promise.reject(error); }
            delete context.inventory;
        }
        if (!context.playerCharacter && context.characterProfileData && typeof context.characterProfileData === 'object') {
            const profile = { ...context.characterProfileData as Record<string, unknown> };
            if (Object.hasOwn(profile, 'hp')) { value.playerCreationTemplate = { hp: profile.hp }; delete profile.hp; }
            context.characterProfileData = profile;
        } else if (context.playerCharacter) delete value.playerCreationTemplate;
        value.context = context;
    }
    if (captured?.format === 'canonical-state-save-token-v1') for (const message of value.messages ?? []) {
        for (const field of ['reasoning_content', 'reasoningContent', 'reasoning', 'thinking', 'sceneId', 'acceptanceBinding', 'draftSetId', 'selectedRevisionId', 'displayedRevisionId', 'draftHash', 'draftStatus', 'pendingCommit', 'commitFailed', 'swipeSet', 'swipeActiveIndex']) delete message[field];
    }
    const body = JSON.stringify(checked ? { requestId: crypto.randomUUID(), state: value } : value);
    const write = async () => {
        if (campaignSessionsEnabled()) await registerCampaignSession(id);
        const current = tokens.get(id);
        if (captured && (!current || scope(captured) !== scope(current))) throw new Error('managed-state-version-conflict');
        if(captured && current && (captured.head !== current.head || captured.draftVersion !== current.draftVersion)
            && capturedRevisions.get(captured)!==(tokenRevisions.get(id) ?? 0)) throw new Error('managed-state-version-conflict');
        // This queue's own successful tracked save may advance the head as well
        // as the residual version. A read, lifecycle response or another writer
        // rotates tokenRevisions and still invalidates the queued capture.
        if (captured && tokenKey(captured) !== tokenKey(current) && capturedRevisions.get(captured) !== (tokenRevisions.get(id) ?? 0)) throw new Error('managed-state-version-conflict');
        const token = captured ? { ...current! } : undefined;
        const response = await fetch(`${API_BASE}/campaigns/${id}/${checked ? 'core/state-save' : 'state'}`, { method: checked ? 'POST' : 'PUT', headers: {
            'Content-Type': 'application/json', ...(token ? { [header]: encodeURIComponent(JSON.stringify(token)) } : {}),
            ...campaignSessionHeaders(id, captured ? queuedAdmissions.get(captured) : undefined),
        }, body });
        if (!response.ok) {
            const value = await response.json().catch(() => ({}));
            throw new Error(`Campaign save failed: HTTP ${response.status}${value.code ? ` (${value.code})` : ''}`);
        }
        readOwnSaveToken(id, response, current);
        failures.delete(id);
    };
    const previous = pending.get(id);
    const next = previous ? previous.catch(() => {}).then(write) : write();
    pending.set(id, next);
    const finished = () => { if (pending.get(id) === next) pending.delete(id); };
    void next.then(finished, error => { failures.set(id, error); finished(); });
    return next;
}

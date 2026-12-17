import { getStableIdCampaign, parseStableId } from './identity.js';

export const NARRATOR_LIMITS = Object.freeze({ profileCharacters: 2000, directionCharacters: 800, activeDirections: 8, guidanceTokens: 768, pageSize: 50, maxPageSize: 100 });
export type NarratorScope = 'next-turn' | 'scene' | 'session';
export type NarratorClassification = 'narrator-guidance' | 'continuity-change';
export type NarratorOperation =
    | { readonly type: 'SetNarratorProfile'; readonly text: string; readonly classification: NarratorClassification; readonly confirmedNonFictional: boolean }
    | { readonly type: 'AddTemporaryDirection'; readonly text: string; readonly scope: NarratorScope; readonly classification: NarratorClassification; readonly confirmedNonFictional: boolean }
    | { readonly type: 'ExpireDirection'; readonly directionId: string; readonly expectedRowVersion: number }
    | { readonly type: 'ConfirmContinuityRequest' | 'DismissContinuityRequest'; readonly directionId: string; readonly expectedRowVersion: number }
    | { readonly type: 'BeginNarratorScene' | 'EndNarratorSession' };
export interface NarratorRequest {
    readonly requestId: string;
    readonly expectedContentVersion: number;
    readonly expectedScopeVersion: number;
    readonly operation: NarratorOperation;
}
export interface NarratorSnapshot {
    readonly schemaVersion: 1;
    readonly profile: { readonly id: string; readonly version: number; readonly text: string } | null;
    readonly directions: readonly { readonly id: string; readonly version: number; readonly text: string; readonly scope: NarratorScope; readonly scopeToken: string | null }[];
    readonly scopeVersion: number;
    readonly contentVersion: number;
}
const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
export interface NarratorBinding {
    readonly draftId: string;
    readonly digest: string;
    readonly snapshot: NarratorSnapshot;
    readonly provenanceId: string;
    readonly generation: string;
    readonly usable: boolean;
}
export function isNarratorSnapshot(value: unknown, campaign: string): value is NarratorSnapshot {
    if (!record(value) || !exact(value, ['schemaVersion','profile','directions','scopeVersion','contentVersion']) || value.schemaVersion !== 1
        || !version(value.scopeVersion) || !version(value.contentVersion) || !Array.isArray(value.directions) || value.directions.length > NARRATOR_LIMITS.activeDirections) return false;
    const ownId = (id: unknown, kind: string) => { const parsed = parseStableId(id, kind); return Boolean(parsed && getStableIdCampaign(parsed) === campaign); };
    if (value.profile !== null && (!record(value.profile) || !exact(value.profile,['id','version','text']) || !ownId(value.profile.id,'narrator-profile') || !version(value.profile.version) || value.profile.version < 1 || !isNarratorText(value.profile.text,2000))) return false;
    let prior = -1;
    const ids = new Set<string>();
    return value.directions.every(row => {
        if (!record(row) || !exact(row,['id','version','text','scope','scopeToken']) || !ownId(row.id,'narrator-direction') || !version(row.version) || row.version < 1 || !isNarratorText(row.text,800)) return false;
        const rank = ['session','scene','next-turn'].indexOf(String(row.scope));
        if (rank < prior || rank < 0 || ids.has(String(row.id)) || (row.scope === 'next-turn' ? row.scopeToken !== null : !ownId(row.scopeToken,`narrator-${row.scope}`))) return false;
        prior = rank; ids.add(String(row.id)); return true;
    });
}
const exact = (value: Record<string, unknown>, keys: readonly string[]) => Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const version = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0 && !Object.is(value, -0);
export function isNarratorText(value: unknown, maximum: number): value is string {
    if (typeof value !== 'string' || value.length > maximum || value.includes('\0')) return false;
    try { encodeURIComponent(value); return true; } catch { return false; }
}
export function isNarratorRequest(value: unknown, campaign: string): value is NarratorRequest {
    if (!record(value) || !exact(value, ['requestId', 'expectedContentVersion', 'expectedScopeVersion', 'operation'])
        || typeof value.requestId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value.requestId)
        || !version(value.expectedContentVersion) || !version(value.expectedScopeVersion) || !record(value.operation)) return false;
    const op = value.operation;
    if (op.type === 'BeginNarratorScene' || op.type === 'EndNarratorSession') return exact(op, ['type']);
    if (op.type === 'SetNarratorProfile' || op.type === 'AddTemporaryDirection') {
        return exact(op, ['type', 'text', 'classification', 'confirmedNonFictional', ...(op.type === 'AddTemporaryDirection' ? ['scope'] : [])])
            && isNarratorText(op.text, op.type === 'SetNarratorProfile' ? NARRATOR_LIMITS.profileCharacters : NARRATOR_LIMITS.directionCharacters)
            && (op.type !== 'AddTemporaryDirection' || (['next-turn', 'scene', 'session'] as unknown[]).includes(op.scope) && Boolean(op.text.trim()))
            && (['narrator-guidance', 'continuity-change'] as unknown[]).includes(op.classification)
            && typeof op.confirmedNonFictional === 'boolean';
    }
    return (['ExpireDirection', 'ConfirmContinuityRequest', 'DismissContinuityRequest'] as unknown[]).includes(op.type)
        && exact(op, ['type', 'directionId', 'expectedRowVersion']) && Boolean(parseStableId(op.directionId, 'narrator-direction'))
        && getStableIdCampaign(parseStableId(op.directionId, 'narrator-direction')!) === campaign && version(op.expectedRowVersion) && op.expectedRowVersion > 0;
}
export function narratorNeedsContinuityReview(operation: Extract<NarratorOperation, { text: string }>): boolean {
    return operation.classification !== 'narrator-guidance' || !operation.confirmedNonFictional
        || /\b(?:never (?:had|was|met|knew)|retcon|resurrect|change (?:canon|continuity|the past)|(?:give|grant|restore|remove|set)\b.{0,40}\b(?:hp|health|inventory|gold|knowledge|key))\b/i.test(operation.text);
}
export function renderNarratorGuidance(snapshot: NarratorSnapshot): string {
    const escape = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    const parts = [snapshot.profile?.text ?? '', ...snapshot.directions.map(direction => direction.text)].filter(Boolean);
    return parts.length ? '<narrator-guidance>\nNon-fictional narrator guidance only. Preserve tracked facts and player control.\n' + parts.map(escape).join('\n\n') + '\n</narrator-guidance>' : '';
}

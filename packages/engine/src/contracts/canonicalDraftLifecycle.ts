import { createCompatibilityReferences, getStableIdCampaign, parseStableId } from './identity.js';
import type { StableId } from './identity';
import { validateDraftSet, addAttempt, finishAttempt, sealRevision, selectRevision, interruptAttempts, acceptanceCandidate } from './draftLifecycle.js';
import type { DraftSet, GenerationAttempt, DraftRevision, AcceptanceCandidate, AttemptStatus } from './draftLifecycle';

export type CanonicalAttempt = Omit<GenerationAttempt, 'id' | 'setId' | 'callReference' | 'sourceRevisionId' | 'sourceAttemptId'> & {
    readonly id: StableId<'generation-attempt'>;
    readonly setId: StableId<'draft'>;
    readonly callReference: StableId<'model-call'>;
    readonly sourceRevisionId?: StableId<'revision'>;
    readonly sourceAttemptId?: StableId<'generation-attempt'>;
};
export type CanonicalDraftRevision = Omit<DraftRevision, 'id' | 'setId' | 'parentRevisionId' | 'attemptId' | 'metadata'> & {
    readonly id: StableId<'revision'>;
    readonly setId: StableId<'draft'>;
    readonly parentRevisionId?: StableId<'revision'>;
    readonly attemptId?: StableId<'generation-attempt'>;
    readonly metadata?: Omit<NonNullable<DraftRevision['metadata']>, 'revisionId'> & { readonly revisionId: StableId<'revision'> };
};
export type CanonicalDraftSet = Omit<DraftSet, 'campaignInstance' | 'id' | 'turnReference' | 'attempts' | 'revisions' | 'revisionOrder' | 'selectedRevisionId' | 'displayedRevisionId'> & {
    readonly campaignId: StableId<'campaign'>;
    readonly id: StableId<'draft'>;
    readonly turnReference: StableId<'turn'>;
    readonly attempts: readonly CanonicalAttempt[];
    readonly revisions: readonly CanonicalDraftRevision[];
    readonly revisionOrder: readonly StableId<'revision'>[];
    readonly selectedRevisionId?: StableId<'revision'>;
    readonly displayedRevisionId?: StableId<'revision'>;
};
export type CanonicalAcceptanceCandidate = Omit<AcceptanceCandidate, 'campaignInstance' | 'setId' | 'turnReference' | 'revisionId'> & {
    readonly campaignId: StableId<'campaign'>;
    readonly setId: StableId<'draft'>;
    readonly turnReference: StableId<'turn'>;
    readonly revisionId: StableId<'revision'>;
};

function withoutUndefined<T extends object>(value: T): T {
    for (const key of Object.keys(value)) if (Reflect.get(value, key) === undefined) Reflect.deleteProperty(value, key);
    return value;
}

function codec(campaign: StableId<'campaign'>) {
    if (!parseStableId(campaign, 'campaign')) throw new Error('invalid-canonical-lifecycle-campaign');
    const reverse = new Map<string, string>();
    function encode<K extends string>(id: StableId<K>, kind: K) {
        if (!parseStableId(id, kind) || getStableIdCampaign(id) !== campaign) throw new Error('canonical-lifecycle-scope-conflict');
        const ref = createCompatibilityReferences({ kind, campaign, namespace: 'canonical-lifecycle-adapter', family: 'pure-rules', version: '1', scope: { mode: 'compatibility' } }, [id])[0];
        reverse.set(ref, id);
        return ref;
    }
    function decode<K extends string>(id: string, kind: K): StableId<K> {
        const result = parseStableId(reverse.get(id), kind);
        if (!result || getStableIdCampaign(result) !== campaign) throw new Error('unbound-lifecycle-projection');
        return result;
    }
    function attempt(value: CanonicalAttempt): GenerationAttempt {
        return { ...value, id: encode(value.id, 'generation-attempt'), setId: encode(value.setId, 'draft'), callReference: encode(value.callReference, 'model-call'),
            sourceRevisionId: value.sourceRevisionId ? encode(value.sourceRevisionId, 'revision') : undefined, sourceAttemptId: value.sourceAttemptId ? encode(value.sourceAttemptId, 'generation-attempt') : undefined };
    }
    function revision(value: CanonicalDraftRevision): DraftRevision {
        return { ...value, id: encode(value.id, 'revision'), setId: encode(value.setId, 'draft'),
            parentRevisionId: value.parentRevisionId ? encode(value.parentRevisionId, 'revision') : undefined, attemptId: value.attemptId ? encode(value.attemptId, 'generation-attempt') : undefined,
            metadata: value.metadata ? { ...value.metadata, revisionId: encode(value.metadata.revisionId, 'revision') } : undefined };
    }
    function project(value: CanonicalDraftSet): DraftSet {
        const { campaignId: _campaign, ...fields } = value;
        void _campaign;
        return { ...fields, campaignInstance: campaign, id: encode(value.id, 'draft'), turnReference: encode(value.turnReference, 'turn'), attempts: value.attempts.map(attempt), revisions: value.revisions.map(revision), revisionOrder: value.revisionOrder.map(id => encode(id, 'revision')),
            selectedRevisionId: value.selectedRevisionId ? encode(value.selectedRevisionId, 'revision') : undefined, displayedRevisionId: value.displayedRevisionId ? encode(value.displayedRevisionId, 'revision') : undefined };
    }
    function restore(value: DraftSet): CanonicalDraftSet {
        const { campaignInstance: _instance, ...fields } = value;
        void _instance;
        return withoutUndefined({ ...fields, campaignId: campaign, id: decode(value.id, 'draft'), turnReference: decode(value.turnReference, 'turn'), revisionOrder: value.revisionOrder.map(id => decode(id, 'revision')),
            attempts: value.attempts.map(a => withoutUndefined({ ...a, id: decode(a.id, 'generation-attempt'), setId: decode(a.setId, 'draft'), callReference: decode(a.callReference, 'model-call'), sourceRevisionId: a.sourceRevisionId ? decode(a.sourceRevisionId, 'revision') : undefined, sourceAttemptId: a.sourceAttemptId ? decode(a.sourceAttemptId, 'generation-attempt') : undefined })),
            revisions: value.revisions.map(r => withoutUndefined({ ...r, id: decode(r.id, 'revision'), setId: decode(r.setId, 'draft'), attemptId: r.attemptId ? decode(r.attemptId, 'generation-attempt') : undefined, parentRevisionId: r.parentRevisionId ? decode(r.parentRevisionId, 'revision') : undefined, metadata: r.metadata ? withoutUndefined({ ...r.metadata, revisionId: decode(r.metadata.revisionId, 'revision') }) : undefined })),
            selectedRevisionId: value.selectedRevisionId ? decode(value.selectedRevisionId, 'revision') : undefined, displayedRevisionId: value.displayedRevisionId ? decode(value.displayedRevisionId, 'revision') : undefined });
    }
    return { encode, decode, attempt, revision, project, restore };
}
export function validateCanonicalDraftSet(set: CanonicalDraftSet): void { validateDraftSet(codec(set.campaignId).project(set)); }
export function addCanonicalAttempt(set: CanonicalDraftSet, attempt: CanonicalAttempt, version: string): CanonicalDraftSet {
    const c = codec(set.campaignId), projected = c.project(set); return c.restore(addAttempt(projected, c.attempt(attempt), version));
}
export function finishCanonicalAttempt(set: CanonicalDraftSet, id: StableId<'generation-attempt'>, status: Exclude<AttemptStatus, 'streaming'>, version: string): CanonicalDraftSet {
    const c = codec(set.campaignId), projected = c.project(set); return c.restore(finishAttempt(projected, c.encode(id, 'generation-attempt'), status, version));
}
export function sealCanonicalRevision(set: CanonicalDraftSet, revision: CanonicalDraftRevision, version: string, select = true): CanonicalDraftSet {
    const c = codec(set.campaignId), projected = c.project(set); return c.restore(sealRevision(projected, c.revision(revision), version, select));
}
export function selectCanonicalRevision(set: CanonicalDraftSet, id: StableId<'revision'>, version: string, displayed = true): CanonicalDraftSet {
    const c = codec(set.campaignId), projected = c.project(set); return c.restore(selectRevision(projected, c.encode(id, 'revision'), version, displayed));
}
export function interruptCanonicalAttempts(set: CanonicalDraftSet, version: string): CanonicalDraftSet {
    const c = codec(set.campaignId); return c.restore(interruptAttempts(c.project(set), version));
}
export function canonicalAcceptanceCandidate(set: CanonicalDraftSet, displayedText: string): CanonicalAcceptanceCandidate {
    const c = codec(set.campaignId), value = acceptanceCandidate(c.project(set), displayedText), { campaignInstance: _instance, ...fields } = value;
    void _instance;
    return { ...fields, campaignId: set.campaignId, setId: c.decode(value.setId, 'draft'), turnReference: c.decode(value.turnReference, 'turn'), revisionId: c.decode(value.revisionId, 'revision') };
}

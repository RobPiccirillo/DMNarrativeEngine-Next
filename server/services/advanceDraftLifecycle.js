const error=code=>{ throw Object.assign(new Error(code),{ code,statusCode:409 }); };
const movementPosition=context=>JSON.stringify([context.currentPlaceId ?? null,context.currentFeature ?? null,context.worldDay ?? null,context.travel ?? null,context.travelMinutesToday ?? 0]);

/** One host workflow; both storage backends use the Phase 3 pure lifecycle rules. */
export async function advanceDraftLifecycle(options) {
    const text=options.request.text,needed=['finish','edit'].includes(options.request.action) && text!==undefined;
    const preparedHash=needed?await options.hash(text):null;
    return advancePreparedDraftLifecycle({ ...options,hash:()=>preparedHash });
}
export function advancePreparedDraftLifecycle({ view,request,readState,reference,scope,version,hash:hashText,semantic,rules }) {
        const document = structuredClone(view.document);
        let set = document.sets.find(candidate => candidate.id === document.activeSetId);
        let result = {};
        if (request.action === 'begin') {
            if (!['initial', 'retry', 'swipe', 'continue', 'regenerate'].includes(request.kind)) error('invalid-attempt-kind');
            const saved = readState(), message = saved.messages.find(message => message.id === request.assistantMessageId && message.role === 'assistant');
            const source = saved.messages.find(message => message.id === request.sourceMessageId && message.role === 'user');
            if (!message || !source || source.id === message.id || saved.messages.indexOf(source) >= saved.messages.indexOf(message)) error('invalid-attempt-source');
            if (message.sceneId || message.acceptanceBinding || document.sets.some(previous => previous.sourceMessageId === source.id && previous.state === 'accepted')) error('accepted-turn-cannot-become-a-draft');
            if ((source.displayContent ?? source.content) !== request.archivedUserText) error('source-text-conflict');
            if (!set) {
                if (request.kind !== 'initial') error('missing-source-draft');
                set = { id: reference('draft'), ...scope, turnReference: reference('turn'),
                    sourceMessageId: source.id, assistantMessageId: message.id, archivedUserText: request.archivedUserText,
                    expectedHead: view.head, revisionOrder: [], revisions: [], attempts: [], selectionVersion: version(), state: 'draft' };
                document.sets.push(set); document.activeSetId = set.id;
            }
            if (set.assistantMessageId !== message.id || set.sourceMessageId !== source.id || set.expectedHead !== view.head) error('active-draft-conflict');
            if (request.kind === 'initial' && set.attempts.length) error('initial-attempt-exists');
            const previousAttempt = set.attempts.at(-1);
            const currentPosition = movementPosition(saved.context);
            const inheritedPosition = set.revisions.find(revision => revision.id === set.selectedRevisionId)?.generationPosition ?? previousAttempt?.generationPosition;
            const generationPosition = request.generationPosition ?? (request.kind === 'initial' ? currentPosition : inheritedPosition ?? currentPosition);
            if (typeof generationPosition !== 'string' || generationPosition !== currentPosition && generationPosition !== inheritedPosition) error('generation-position-source-conflict');
            const attempt = { id: reference('generation-attempt'), setId: set.id, kind: request.kind,
                generationPosition,
                profileId: request.profileId, callReference: reference('model-call'), status: 'streaming',
                ...(set.selectedRevisionId ? { sourceRevisionId: set.selectedRevisionId } : {}),
                ...(previousAttempt && ['retry', 'regenerate'].includes(request.kind) ? { sourceAttemptId: previousAttempt.id } : {}) };
            set = rules.addAttempt(set, attempt, version()); result = { attempt };
        } else {
            if (!set || set.id !== request.setId) error('active-draft-conflict');
            if (request.action === 'restore') set = rules.interruptAttempts(set, version());
            else if (request.action === 'select') {
                const revision = set.revisions.find(revision => revision.id === request.revisionId);
                if (!revision || revision.text !== request.displayedText) error('selection-text-conflict');
                set = rules.selectRevision(set, revision.id, version());
            } else if (request.action === 'finish') {
                const attempt = set.attempts.find(attempt => attempt.id === request.attemptId);
                if (!attempt) error('unknown-attempt');
                if (attempt.status !== 'streaming') error('attempt-already-finalized');
                if (!['completed', 'failed', 'aborted'].includes(request.status)) error('invalid-attempt-status');
                set = rules.finishAttempt(set, attempt.id, request.status, version());
                if (request.text !== undefined) {
                    if (request.status !== 'completed' && !(request.status === 'aborted' && attempt.kind === 'continue')) error('failed-attempt-cannot-finalize');
                    const hash = hashText(request.text), revisionId = reference('revision');
                    const revision = { id: revisionId, setId: set.id, attemptId: attempt.id, reason: attempt.kind, provenance: 'host-generation', text: request.text, hash,
                        ...(attempt.kind === 'continue' ? { parentRevisionId: attempt.sourceRevisionId } : {}),
                        ...(attempt.generationPosition ? { generationPosition: attempt.generationPosition } : {}),
                        ...(request.metadata ? { metadata: { revisionId, hash, version: version(), sceneStakes: request.metadata.sceneStakes, tagPresent: request.metadata.tagPresent } } : {}) };
                    set = rules.sealRevision(set, revision, version(), request.select !== false); result = { revision };
                }
            } else if (request.action === 'edit') {
                if (request.parentRevisionId !== set.selectedRevisionId) error('stale-edit-parent');
                const revisionId = reference('revision'), hash = hashText(request.text);
                const generationPosition = set.revisions.find(revision => revision.id === set.selectedRevisionId)?.generationPosition;
                const revision = { id: revisionId, setId: set.id, parentRevisionId: set.selectedRevisionId,
                    reason: 'edit', provenance: 'user-edit', text: request.text, hash,
                    ...(generationPosition ? { generationPosition } : {}) };
                set = rules.sealRevision(set, revision, version()); result = { revision };
            } else if (request.action === 'discard') {
                if (!['draft', 'ready', 'streaming'].includes(set.state)) error('draft-not-editable');
                set = { ...set, state: 'discarded', selectionVersion: version() }; document.activeSetId = null;
            } else error('unknown-lifecycle-action');
        }
        document.sets = document.sets.map(candidate => candidate.id === set.id ? set : candidate);
        if (request.transitionId) document.transitions = [...(document.transitions ?? []), { id: request.transitionId, request: semantic(request), result }];
    return { document,result,set };
}

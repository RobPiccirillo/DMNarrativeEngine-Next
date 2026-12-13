import { advanceDraftLifecycle } from './advanceDraftLifecycle.js';
import { managedStateToken } from './managedStateSave.js';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createCompatibilityReferences } from '@narrative/engine/contracts/identity';
import { addAttempt, finishAttempt, sealRevision, selectRevision, interruptAttempts } from '@narrative/engine/contracts/draftLifecycle';
import { upgradeLegacyPending } from '@narrative/engine/contracts/draftCompatibility';
import { CAMPAIGNS_DIR, DATA_DIR, validateCampaignId } from '../lib/fileStore.js';
import { withCampaignLock } from '../lib/writeLock.js';
import { readExact, readStrictJson, byteVersion } from '../lib/durablePublication.js';
import { createLegacyDraftRepository, serverStoryHash } from './legacyDraftRepository.js';
import { createLegacyAcceptanceJournal, semanticBytes } from './legacyAcceptanceJournal.js';

const error = code => { throw Object.assign(new Error(code), { statusCode: 409, code }); };
export const lifecycleReference = (instance, kind, locator = randomUUID()) => createCompatibilityReferences({ kind,
    campaign: instance, namespace: 'legacy-runtime', family: 'phase3-lifecycle', version: '1', scope: { mode: 'compatibility' } }, [locator])[0];

export function createDraftLifecycleService({ directory = CAMPAIGNS_DIR, authorityDirectory = path.join(DATA_DIR, 'authority'),adopted } = {}) {
    const file = (id, suffix) => { validateCampaignId(id); return path.join(directory, id + suffix); };
    const state = id => readStrictJson(file(id, '.state.json'));
    const repository = (id, instance,lookup) => adopted?adopted.repository(id,instance,lookup):createLegacyDraftRepository({ directory, storageId: id, campaignInstance: instance });
    const journal = (id, instance) => adopted?adopted.journal(id,instance):createLegacyAcceptanceJournal({ directory, storageId: id, campaignInstance: instance, targets: {} });

    function legacyBinding(id) {
        const control = readStrictJson(path.join(authorityDirectory, id + '.authority.json'));
        if (control !== null) error('authority-binding-requires-review');
        const saved = state(id);
        if (!saved || !Array.isArray(saved.messages) || !saved.context) error('missing-legacy-state');
        const prose = readExact(file(id, '.archive.md'));
        const index = readStrictJson(file(id, '.archive.index.json')) ?? [];
        if (!Array.isArray(index)) error('invalid-legacy-index');
        const ids = [...(prose?.toString('utf8') ?? '').matchAll(/^## SCENE (\d+)\r?$/gm)].map(match => match[1]);
        if (new Set(ids).size !== ids.length || new Set(index.map(entry => entry.sceneId)).size !== index.length
            || ids.length !== index.length || ids.some(scene => !index.some(entry => entry.sceneId === scene))) error('legacy-archive-evidence-conflict');
        if (saved.messages.some(message => message.sceneId && !ids.includes(message.sceneId))) error('legacy-scene-stamp-conflict');
        return { saved, anchor: { head: `legacy-head:${randomUUID()}`, highWater: Math.max(0, ...ids.map(Number)),
            sources: { state: byteVersion(readExact(file(id, '.state.json'))), archive: byteVersion(prose), index: byteVersion(readExact(file(id, '.archive.index.json'))) } } };
    }

    async function load(id, initialize = false,lookup) {
        if(adopted) adopted.assertOwner(id);
        if (readStrictJson(path.join(authorityDirectory, id + '.authority.json')) !== null) error('authority-binding-requires-review');
        const raw = readStrictJson(file(id, '.drafts.json'));
        if (!raw) {
            if(adopted) error('missing-adopted-legacy-drafts');
            if (readStrictJson(file(id, '.acceptance.json'))) error('missing-managed-drafts');
            const saved = state(id);
            if (!initialize && !saved?.messages?.some(message => message.pendingCommit || message.commitFailed)) return { managed: false };
            const binding = legacyBinding(id), instance = randomUUID();
            const document = { schemaVersion: 1, campaignInstance: instance, activeSetId: null, sets: [], conflicts: [], anchor: binding.anchor,
                storageGuard: { format: 'legacy-storage-scope-v1', storageId: id, token: randomUUID(), phase: 'ready', history: [] } };
            if (binding.saved.messages.some(message => message.pendingCommit || message.commitFailed)) {
                const upgraded = await upgradeLegacyPending({ campaignInstance: instance, expectedHead: binding.anchor.head,
                    messages: binding.saved.messages, hash: serverStoryHash });
                if (upgraded.status === 'ready') { document.sets.push(upgraded.set); document.activeSetId = upgraded.set.id; }
                else document.conflicts.push({ code: upgraded.reason, preserved: upgraded.preserved });
            }
            await repository(id, instance).save('absent', document);
            journal(id, instance).initialize(binding.anchor);
        }
        const document = readStrictJson(file(id, '.drafts.json'));
        const repo = repository(id, document.campaignInstance,lookup);
        let loaded = await repo.load();
        if (!loaded.document.storageGuard) {
            const upgraded = { ...loaded.document, storageGuard: { format: 'legacy-storage-scope-v1', storageId: id, token: randomUUID(), phase: 'ready', history: [] } };
            await repo.save(loaded.version, upgraded); loaded = await repo.load();
        }
        if (loaded.document.storageGuard.phase !== 'ready' || loaded.document.storageGuard.storageId !== id) error('lifecycle-storage-scope-unready');
        let acceptance = journal(id, document.campaignInstance).load();
        if (!acceptance) {
            if (!document.anchor || document.sets.some(set => set.state === 'accepted' || set.state === 'acceptance-pending')) error('missing-managed-acceptance');
            const current = legacyBinding(id);
            if (JSON.stringify(current.anchor.sources) !== JSON.stringify(document.anchor.sources)) error('incomplete-lifecycle-bootstrap-conflict');
            acceptance = journal(id, document.campaignInstance).initialize(document.anchor);
        }
        if (acceptance.maintenance?.some(entry => entry.status !== 'completed')) error('archive-maintenance-recovery-required');
        return { managed: true, document: loaded.document, version: loaded.version, head: acceptance.head, saveToken: adopted?adopted.stateToken(id):managedStateToken(directory, id),
            pendingAcceptance: acceptance.commands.find(command => command.status !== 'completed') ?? null,
            unacknowledged: acceptance.commands.filter(command => command.status === 'completed' && !command.acknowledged).map(command => ({ logicalKey: command.logicalKey, outcome: command.outcome })) };
    }

    const inspect = id => withCampaignLock(id, () => load(id));
    const initialize = id => withCampaignLock(id, () => load(id, true));
    const transition = (id, request) => withCampaignLock(id, async () => {
        const view = await load(id, request.action === 'begin',request);
        if (!view.managed) error('missing-draft-lifecycle');
        if (request.transitionId !== undefined && (typeof request.transitionId !== 'string' || !/^[a-f0-9-]{36}$/.test(request.transitionId))) error('invalid-transition-id');
        const historical = view.document.transitions?.find(transition => transition.id === request.transitionId);
        if (historical) {
            if (historical.request !== semanticBytes(request)) error('idempotency-key-reused');
            return { ...view, ...historical.result };
        }
        adopted?.assertRequestCurrent?.(id,request);
        if (request.expectedVersion !== undefined && request.expectedVersion !== view.version) error('draft-version-conflict');
        if (request.action !== 'begin' && request.expectedVersion === undefined) error('draft-version-required');
        if (view.pendingAcceptance) error('acceptance-recovery-required');
        if (view.unacknowledged?.length) error('acceptance-acknowledgement-required');
        if (view.document.conflicts.length) error('legacy-recovery-required');
        const { document,result }=await advanceDraftLifecycle({ view,request,readState:()=>state(id),reference:kind=>lifecycleReference(view.document.campaignInstance,kind),scope:{ campaignInstance:view.document.campaignInstance },version:()=>randomUUID(),hash:serverStoryHash,semantic:semanticBytes,rules:{ addAttempt,finishAttempt,sealRevision,selectRevision,interruptAttempts } });
        await repository(id, view.document.campaignInstance).save(view.version, document);
        return { ...await load(id), ...result };
    });
    return { inspect, transition, initialize };
}

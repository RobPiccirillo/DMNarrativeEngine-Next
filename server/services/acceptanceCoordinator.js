import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { acceptanceCandidate } from '@narrative/engine/contracts/draftLifecycle';
import { canonicalAcceptanceCandidate } from '@narrative/engine/contracts/canonicalDraftLifecycle';
import { isHostAcceptanceCommand,acceptanceCampaign } from '@narrative/engine/contracts/hostAcceptance';
import { CAMPAIGNS_DIR, DATA_DIR, validateCampaignId } from '../lib/fileStore.js';
import { readExact, readStrictJson, byteVersion } from '../lib/durablePublication.js';
import { withCampaignLock } from '../lib/writeLock.js';
import { createLegacyAcceptanceJournal, semanticBytes } from './legacyAcceptanceJournal.js';
import { createLegacyDraftRepository } from './legacyDraftRepository.js';
import { lifecycleReference } from './draftLifecycleService.js';
import { prepareLegacyArchive, prepareLegacyChapterSeal } from './legacyArchivePreparation.js';
import { makeAcceptancePlans } from './acceptancePlans.js';

const fail = code => { throw Object.assign(new Error(code), { code, statusCode: 409 }); };
const suffixes = Object.freeze({ archive: '.archive.md', index: '.archive.index.json', entities: '.entities.json', chapters: '.archive.chapters.json',
    state: '.state.json', npcs: '.npcs.json', locations: '.locations.json', drafts: '.drafts.json', divergence: '.divergence.json',
    timeline: '.timeline.json', relationshipNpcToMc: '.relationship-memory.npc-to-mc.json', relationshipNpcToNpc: '.relationship-memory.npc-to-npc.json' });

export function createAcceptanceCoordinator({ directory = CAMPAIGNS_DIR, authorityDirectory = path.join(DATA_DIR, 'authority'), authorityRouter,openBackend,modTargets = () => ({}), boundary = () => {}, dispatchArchiveEmbedding } = {}) {
    const tickets = new Map();
    const campaignOperation=(id,action)=>withCampaignLock(id,()=>authorityRouter?authorityRouter.withCampaignConnection(id,action):action());
    const file = (id, suffix) => { validateCampaignId(id); return path.join(directory, id + suffix); };
    function registry(retainedTargets={}) {
        const targetRegistry = { ...suffixes, ...retainedTargets, ...modTargets() };
        for (const [name, suffix] of Object.entries(targetRegistry)) {
            if (Object.hasOwn(suffixes, name) && suffixes[name] !== suffix) fail('invalid-built-in-effect-target');
            if (!Object.hasOwn(suffixes, name) && (!name.startsWith('mod.') || typeof suffix !== 'string' || !/^\.mod-[a-zA-Z0-9_.-]+\.json$/.test(suffix))) fail('invalid-mod-effect-target');
        }
        return targetRegistry;
    }
    function open(id,lookup={}) {
        const backend=openBackend?.(id,lookup,registry()); if(backend) return backend;
        if(authorityRouter) {
            const selected=authorityRouter.resolve(id);
            if(selected.selection==='sqlite' || selected.legacyAdapter) return authorityRouter.openAcceptance(id,{ targetRegistry:registry(),lookup });
        }
        const raw = readStrictJson(file(id, '.acceptance.json'));
        if (!raw) fail('missing-acceptance-journal');
        const storage = readStrictJson(file(id, '.drafts.json'))?.storageGuard;
        if (!storage || storage.phase !== 'ready' || storage.storageId !== id) fail('lifecycle-storage-scope-unready');
        const retainedTargets = Object.assign({}, ...raw.commands.map(command => command.frozen?.targetRegistry ?? {}));
        const targetRegistry=registry(retainedTargets);
        const journal = createLegacyAcceptanceJournal({ directory, storageId: id, campaignInstance: raw.campaignInstance, targets: targetRegistry, allowDraftTarget: true, boundary });
        return { journal, document: journal.load(), instance: raw.campaignInstance, targetRegistry, storage };
    }
    const targetSuffix=(opened,target)=>opened.targetRegistry[target] ?? (target==='lore'?'.lore.json':fail('unknown-effect-target'));
    const targetBytes=(id,opened,target)=>opened.native || opened.routed?opened.readTargetBytes(target):readExact(file(id,targetSuffix(opened,target)));
    const readTarget=(id,opened,target,fallback)=>opened.native || opened.routed?opened.read(target,fallback):readStrictJson(file(id,targetSuffix(opened,target))) ?? fallback;
    function authority(id,opened) {
        if(opened.native || opened.routed) return opened.assertReady();
        if (readStrictJson(path.join(authorityDirectory, id + '.authority.json')) !== null) fail('unsupported-acceptance-authority');
    }
    async function validateCandidate(id, requested, opened) {
        if (!requested || (requested.campaignId ?? requested.campaignInstance) !== opened.instance) fail('invalid-candidate-binding');
        const loaded = opened.native || opened.routed?await opened.loadDrafts():await createLegacyDraftRepository({ directory, storageId: id, campaignInstance: opened.instance }).load();
        if (loaded.status !== 'loaded' || loaded.document.conflicts.length) fail('draft-recovery-required');
        const set = loaded.document.sets.find(set => set.id === requested.setId);
        if (!set || set.id !== loaded.document.activeSetId) fail('stale-draft-set');
        const saved = readTarget(id,opened,'state',null);
        const messages = saved?.messages?.filter(message => message.id === set.assistantMessageId) ?? [];
        const users = saved?.messages?.filter(message => message.id === set.sourceMessageId && message.role === 'user') ?? [];
        if (messages.length !== 1 || messages[0].role !== 'assistant' || users.length !== 1 || (users[0].displayContent ?? users[0].content) !== set.archivedUserText) fail('candidate-message-binding-conflict');
        const exact = opened.native?canonicalAcceptanceCandidate(set,messages[0].content):acceptanceCandidate(set, messages[0].content);
        if (semanticBytes(exact) !== semanticBytes(requested)) fail('stale-selection');
        if (opened.document.head !== exact.expectedHead) fail('version-conflict');
        authority(id,opened);
        return { set, revision: set.revisions.find(revision => revision.id === exact.revisionId), saved, drafts: loaded.document };
    }
    const historical = (opened, candidate) => opened.document.commands.find(command => semanticBytes(command.frozen.candidate) === semanticBytes(candidate));
    const result = command => ({ status: command.status === 'completed' ? 'duplicate' : 'in-progress', logicalKey: command.logicalKey, outcome: command.outcome, command: command.frozen.command });

    const preflight = (id, candidate, storageToken) => campaignOperation(id, async () => {
        const opened = open(id,{ candidate }), previous = historical(opened, candidate);
        if (previous) {
            if (previous.status === 'completed' || previous.effectGroup) return result(previous);
            const saved = previous.frozen.preparation;
            if (!saved) fail('missing-frozen-preparation');
            if((opened.native || opened.routed) && semanticBytes(saved.targetRegistry)!==semanticBytes(opened.targetRegistry)) fail('prepared-registry-version-conflict');
            for (const [name, version] of Object.entries(saved.versions)) if (byteVersion(targetBytes(id,{ ...opened,targetRegistry:saved.targetRegistry },name)) !== version) fail('prepared-source-version-conflict');
            tickets.set(saved.ticketId, { ...saved, id, command: previous.frozen.command });
            if (byteVersion(targetBytes(id,opened,'lore')) !== saved.loreVersion) fail('prepared-source-version-conflict');
            if(saved.coreControl && semanticBytes(opened.coreControl?.())!==semanticBytes(saved.coreControl)) fail('prepared-control-version-conflict');
            const read = (target, fallback) => readTarget(id,{ ...opened,targetRegistry:saved.targetRegistry },target,fallback);
            return { status: 'prepare', resumed: true, ticketId: saved.ticketId, command: previous.frozen.command, versions: saved.versions, preview: saved.preview, worldmapInputs: saved.worldmapInputs, turnInputs: saved.turnInputs, generationPosition: saved.generationPosition,
                chapterSeal: prepareLegacyChapterSeal(saved.preview.chapters, saved.preview.timestamp), state: read('state', null), npcs: read('npcs', []), locations: read('locations', []), timeline: read('timeline', []), divergence: read('divergence', null),
                relationships: { npcToMc: read('relationshipNpcToMc', []), npcToNpc: read('relationshipNpcToNpc', []) },
                modTables: Object.fromEntries(Object.keys(saved.targetRegistry).filter(name => name.startsWith('mod.')).map(name => [name, read(name, null)])),
                loreChunks: readTarget(id,opened,'lore',[]), runtimeInput: previous.preparation?.worldmapRuntime ?? null,...(saved.coreControl?{ coreControl:saved.coreControl }:{}) };
        }
        if (opened.native? !storageToken || semanticBytes(storageToken)!==semanticBytes(opened.storage.token):storageToken !== opened.storage.token) fail('stale-storage-scope');
        if (opened.document.commands.some(command => command.status !== 'completed')) fail('unresolved-acceptance');
        const validated = await validateCandidate(id, candidate, opened);
        const prepare=()=>{
        if (!validated.revision.generationPosition && /📍|<!--\s*MOVEMENT\b/i.test(validated.revision.text)) fail('generation-movement-context-unavailable-regenerate');
        let command;
        if(opened.native) command=opened.createCommand(candidate);
        else {
        const commandId = lifecycleReference(opened.instance, 'command'), source = (kind, locator) => ({ type: 'compatibility', kind, id: lifecycleReference(opened.instance, kind, locator) });
        command = { binding: 'legacy-compatibility-v1', campaignInstance: opened.instance,
            campaign: source('campaign', opened.instance), commandId, domainId: 'narrative-evidence', kind: 'story.accept',
            provenance: { origin: 'current-user-action', writerId: 'host.acceptance', turn: { type: 'compatibility', kind: 'turn', id: candidate.turnReference },
                message: source('message', candidate.sourceMessageId), source: { type: 'compatibility', kind: 'revision', id: candidate.revisionId } },
            expectedOwner: 'legacy-runtime', expectedFormatEpoch: opened.formatEpoch ?? 1, expectedVersion: { mode: 'exact', version: candidate.expectedHead }, idempotency: { mode: 'command-id' },
            sources: [source('message', candidate.sourceMessageId)], evidence: [], payload: candidate };
        }
        const commandId=command.commandId;
        if (!isHostAcceptanceCommand(command)) fail('invalid-host-acceptance-command');
        const versions = Object.fromEntries(Object.keys(opened.targetRegistry).map(name => [name, byteVersion(targetBytes(id,opened,name))]));
        const read = (target, fallback) => readTarget(id,opened,target,fallback);
        const preview = prepareLegacyArchive({ sceneNumber: opened.document.highWater + 1, timestamp: Date.now(), userContent: candidate.archivedUserText,
            assistantContent: validated.revision.text, index: read('index', []), entities: read('entities', []), chapters: read('chapters', []), commandId,
            revisionId: candidate.revisionId, hash: candidate.hash });
        const ticketId = randomUUID();
        const worldmapInputs = { now: preview.timestamp, worldSeed: randomUUID().replaceAll('-', ''), journeyId: randomUUID(), transitIds: Array.from({ length: 64 }, () => randomUUID()) };
        const turnInputs = { format: 'legacy-turn-preparation-input-v1', now: preview.timestamp, seed: randomUUID(), ids: Array.from({ length: 256 }, () => randomUUID()) };
        const generationPosition = validated.revision.generationPosition ?? null;
        const coreControl=opened.coreControl?.();
        const response = { status: 'prepare', ticketId, command, versions, preview, worldmapInputs, turnInputs, generationPosition,
            ...(coreControl?{ coreControl }:{}),
            chapterSeal: prepareLegacyChapterSeal(preview.chapters, preview.timestamp), state: validated.saved,
            npcs: read('npcs', []), locations: read('locations', []), timeline: read('timeline', []), divergence: read('divergence', null),
            relationships: { npcToMc: read('relationshipNpcToMc', []), npcToNpc: read('relationshipNpcToNpc', []) },
            modTables: Object.fromEntries(Object.keys(opened.targetRegistry).filter(name => name.startsWith('mod.')).map(name => [name, read(name, null)])),
            loreChunks: readTarget(id,opened,'lore',[]) };
        const ticket = { id, command, versions, preview, worldmapInputs, turnInputs, generationPosition, ...(coreControl?{ coreControl }:{}),loreVersion: byteVersion(targetBytes(id,opened,'lore')), selectionVersion: randomUUID(), targetRegistry: opened.targetRegistry };
        const { expectedOwner: _owner, expectedFormatEpoch: _epoch, ...semanticCommand } = command;
        opened.journal.begin({ commandId, logicalKey: `${opened.instance}/narrative-evidence/command-id/${commandId}`, ...(opened.native?{ campaignId:opened.instance }:{ campaignInstance: opened.instance }), expectedHead: candidate.expectedHead,
            semantic: { schema: opened.native?'host-story-preflight-v1':'legacy-story-accept-v1', command: semanticCommand }, frozen: { command, candidate, targetRegistry: opened.targetRegistry, preparation: { ticketId, versions, preview, worldmapInputs, turnInputs, generationPosition,...(coreControl?{ coreControl }:{}),loreVersion: ticket.loreVersion, selectionVersion: ticket.selectionVersion, targetRegistry: opened.targetRegistry } } }, () => {});
        tickets.set(ticketId, ticket);
        return response;
        };
        return opened.native?opened.prepareIntent(prepare):prepare();
    });

    const makePlans=(ticket,bundle,opened)=>makeAcceptancePlans(ticket,bundle,{ readState:()=>readTarget(ticket.id,opened,'state',null) });

    function reconcile(opened, command) {
        if (command.status === 'completed') return command.outcome;
        const plans = command.frozen.plans;
        if (!Array.isArray(plans) || !plans.length) fail('missing-prepared-effect-plan');
        if (!command.effectGroup || semanticBytes(command.effectGroup.stepIds) !== semanticBytes(plans.map(plan => plan.id))) fail('missing-durable-prepared-effect-group');
        for (const plan of plans) opened.journal.apply(command.logicalKey, plan.id);
        const candidate = command.frozen.candidate;
        return opened.journal.complete(command.logicalKey, plans.map(plan => plan.id), { revisionId: candidate.revisionId, hash: candidate.hash,
            sceneId: String(command.sceneNumber).padStart(3, '0'), deterministicEffectsComplete: true,
            ...(command.frozen.worldmapProjection ? { worldmapProjection: command.frozen.worldmapProjection } : {}) });
    }

    const commit = (id, { ticketId, command, bundle }) => campaignOperation(id, async () => {
        if (!isHostAcceptanceCommand(command)) fail('invalid-acceptance-command');
        const logicalKey = `${acceptanceCampaign(command)}/narrative-evidence/command-id/${command.commandId}`;
        const opened = open(id,{ logicalKey });
        const { expectedOwner: _owner, expectedFormatEpoch: _epoch, ...semanticCommand } = command;
        const semantic = { schema: command.binding==='legacy-compatibility-v1'?'legacy-story-accept-v1':'host-story-preflight-v1', command: semanticCommand };
        const previous = opened.document.commands.find(item => item.logicalKey === logicalKey);
        if (previous && previous.semanticRequest !== semanticBytes(semantic)) fail('idempotency-key-reused');
        if (previous?.effectGroup || previous?.status === 'completed') {
            if (previous.frozen.bundleDigest !== byteVersion(Buffer.from(semanticBytes(bundle)))) fail('idempotency-key-reused');
            return { status: previous.status === 'completed' ? 'duplicate' : 'accepted', logicalKey, outcome: reconcile(opened, previous) };
        }
        if(acceptanceCampaign(command)!==opened.instance) fail('invalid-acceptance-command');
        const ticket = tickets.get(ticketId);
        if (!ticket || ticket.id !== id || semanticBytes(ticket.command) !== semanticBytes(command)) fail('invalid-host-preparation-ticket');
        await validateCandidate(id, command.payload, opened);
        if(opened.native && semanticBytes(ticket.targetRegistry)!==semanticBytes(opened.targetRegistry)) fail('prepared-registry-version-conflict');
        for (const [name, version] of Object.entries(ticket.versions)) if (byteVersion(targetBytes(id,{ ...opened,targetRegistry:ticket.targetRegistry },name)) !== version) fail('prepared-source-version-conflict');
        if (byteVersion(targetBytes(id,opened,'lore')) !== ticket.loreVersion) fail('prepared-source-version-conflict');
        if(ticket.coreControl && semanticBytes(opened.coreControl?.())!==semanticBytes(ticket.coreControl)) fail('prepared-control-version-conflict');
        const plans = makePlans(ticket, bundle,opened);
        if (!previous) fail('missing-acceptance-intent');
        if (previous.preparation?.worldmapRuntime && !bundle.worldmap) fail('missing-worldmap-effect-group');
        opened.journal.prepareGroup(logicalKey, plans, ticket.versions, { plans, bundleDigest: byteVersion(Buffer.from(semanticBytes(bundle))),
            ...(bundle.worldmap ? { worldmapProjection: bundle.worldmap.solverAfter } : {}) });
        tickets.delete(ticketId);
        const outcome = reconcile(opened, opened.journal.load().commands.find(item => item.logicalKey === logicalKey));
        // Derived recall retains the old fresh-append policy. It never runs
        // from historical lookup or reconciliation, and is not an outcome prerequisite.
        if (dispatchArchiveEmbedding) queueMicrotask(() => {
            Promise.resolve().then(() => dispatchArchiveEmbedding({ campaignId: id, logicalKey })).catch(error => console.warn('[Acceptance] Archive embedding incomplete:', error.message));
        });
        return { status: 'accepted', logicalKey, outcome };
    });
    const recover = (id, logicalKey) => campaignOperation(id, () => {
        const opened = open(id,{ logicalKey }), command = opened.document.commands.find(command => command.logicalKey === logicalKey);
        if (!command) fail('unknown-acceptance-command');
        return { status: command.status === 'completed' ? 'duplicate' : 'accepted', logicalKey, outcome: reconcile(opened, command), command: command.frozen.command };
    });
    const acknowledge = (id, logicalKey, head) => campaignOperation(id, () => open(id,{ logicalKey }).journal.acknowledge(logicalKey, head));
    const publication = (id, logicalKey) => campaignOperation(id, () => {
        const opened = open(id,{ logicalKey }), command = opened.document.commands.find(command => command.logicalKey === logicalKey);
        if (!command || command.status !== 'completed') fail('publication-not-current');
        if(opened.native) opened.journal.assertPublication(logicalKey);
        else {
            if(command.outcome.head!==opened.document.head) fail('publication-not-current');
            for (const step of command.steps) if (byteVersion(targetBytes(id,opened,step.target)) !== step.afterVersion) fail('publication-target-conflict');
        }
        const read = (target, fallback) => readTarget(id,opened,target,fallback);
        return { command: command.frozen.command, outcome: command.outcome, state: read('state', null), npcs: read('npcs', []), locations: read('locations', []),
            index: read('index', []), chapters: read('chapters', []), timeline: read('timeline', []), divergence: read('divergence', null),
            relationships: { npcToMc: read('relationshipNpcToMc', []), npcToNpc: read('relationshipNpcToNpc', []) },
            modTables: Object.fromEntries(Object.keys(opened.targetRegistry).filter(name => name.startsWith('mod.')).map(name => [name, read(name, null)])) };
    });
    const freezeWorldMap = (id, ticketId, runtimeInput) => campaignOperation(id, () => {
        const opened = open(id), ticket = tickets.get(ticketId);
        if (!ticket || ticket.id !== id) fail('invalid-host-preparation-ticket');
        if (!runtimeInput || runtimeInput.format !== 'worldmap-solver-input-v1' || runtimeInput.campaignId !== id
            || !['fastest', 'shortest'].includes(runtimeInput.preference)
            || (runtimeInput.transects !== null && !Array.isArray(runtimeInput.transects))
            || Object.keys(runtimeInput).some(key => !['format', 'campaignId', 'preference', 'transects'].includes(key))) fail('invalid-worldmap-solver-input');
        semanticBytes(runtimeInput);
        const logicalKey = `${opened.instance}/narrative-evidence/command-id/${ticket.command.commandId}`;
        return opened.journal.recordPreparation(logicalKey, { worldmapRuntime: runtimeInput });
    });
    return { preflight, commit, recover, acknowledge, freezeWorldMap, publication };
}

import { describe, expect, it, vi } from 'vitest';
import type { AppSettings, EndpointConfig, TurnCallbacks, TurnState } from '../../../types';
import { buildHostFacade, callManualModel, type HostFacade } from '../hostFacade';

const endpoint = (modelName: string): EndpointConfig => ({
    endpoint: `http://${modelName}`,
    apiKey: `${modelName}-secret`,
    modelName,
});

const makeState = (activeCampaignId = 'campaign-a'): TurnState => ({
    input: 'player input',
    displayInput: 'player input',
    settings: {
        contextLimit: 8192,
        aiTier: 'max',
        archiveRecallDepth: 'deep',
        autoArchiveStaleNPCsTurns: 12,
        divergenceScanBudget: 2048,
        enableArchivePlanner: true,
        lodElevateScenes: 3,
        lodImportanceBonus: 4,
        lodSlottedMaxPerScene: 5,
        lodSummaryChapters: 8,
        apiKey: 'legacy-secret',
        providers: [{ apiKey: 'provider-secret' }],
    } as unknown as AppSettings,
    context: { currentPlaceId: 'place-a' } as TurnState['context'],
    messages: [{ id: 'm1', role: 'user', content: 'hello' }],
    condenser: { condensedUpToIndex: 0 } as TurnState['condenser'],
    loreChunks: [{ id: 'l1', header: 'Lore', content: 'text' }],
    npcLedger: [{ id: 'n1', name: 'Nadia' }],
    enemyCompendium: [{ id: 'e1', name: 'Goblin' }],
    enemyCombatConfig: { enemyDiscoveryEnabled: true } as TurnState['enemyCombatConfig'],
    archiveIndex: [{ sceneId: '001', summary: 'scene' }],
    activeCampaignId,
    provider: endpoint('story'),
    getMessages: () => [],
    getFreshProvider: () => endpoint('story'),
    getUtilityEndpoint: () => endpoint('utility'),
    getFreshAuxiliaryProvider: () => endpoint('auxiliary'),
    getRawAuxiliaryProvider: () => endpoint('raw-auxiliary'),
    getRawSummariserProvider: () => endpoint('raw-summariser'),
    onStageNpcIds: ['n1'],
    timeline: [{ sceneId: '001', summary: 'event' }],
    chapters: [],
    pinnedChapterIds: [],
    clearPinnedChapters: vi.fn(),
    setChapters: vi.fn(),
    incrementBookkeepingTurnCounter: vi.fn(() => 1),
    resetBookkeepingTurnCounter: vi.fn(),
    autoBookkeepingInterval: 5,
    getFreshContext: () => ({ currentPlaceId: 'place-a' } as TurnState['context']),
    divergenceRegister: { entries: [], chapterToggles: {}, categoryToggles: {}, lastUpdatedSceneId: '', lastUpdatedAt: 0, version: 2 },
    semanticFacts: [{ id: 'f1', fact: 'fact' }],
});

const makeCallbacks = (): TurnCallbacks => ({
    onCheckingNotes: vi.fn(),
    addMessage: vi.fn(),
    updateLastAssistant: vi.fn(),
    updateLastMessage: vi.fn(),
    updateLastAssistantMessage: vi.fn(),
    updateContext: vi.fn(),
    getFreshLocationState: vi.fn(() => ({ activeCampaignId: 'campaign-a', locationLedger: [], context: {} as TurnState['context'] })),
    setCharacterProfileData: vi.fn(),
    setInventoryItems: vi.fn(),
    setLocationLedger: vi.fn(),
    addLocationSuggestions: vi.fn(),
    setArchiveIndex: vi.fn(),
    updateNPC: vi.fn(),
    addNPC: vi.fn(),
    setCondensed: vi.fn(),
    setStreaming: vi.fn(),
    archiveNPC: vi.fn(),
    restoreNPC: vi.fn(),
});

function visit(value: unknown, path: string, onValue: (value: unknown, path: string) => void): void {
    onValue(value, path);
    if (value === null || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) visit(child, `${path}.${key}`, onValue);
}

function expectDeeplyFrozen(value: unknown): void {
    visit(value, '$', (child) => {
        if (child !== null && typeof child === 'object') expect(Object.isFrozen(child)).toBe(true);
    });
}

describe('HostFacade', () => {
    it('deeply freezes the data snapshot and never exposes settings credentials', () => {
        const facade = buildHostFacade(makeState(), makeCallbacks());
        expectDeeplyFrozen(facade.data);

        const credentialPaths: string[] = [];
        visit(facade, '$', (value, path) => {
            if (typeof value === 'string' && /apiKey/i.test(value)) credentialPaths.push(path);
            if (path.toLowerCase().includes('apikey')) credentialPaths.push(path);
        });
        expect(credentialPaths).toEqual([]);
    });

    it('brokers all six model roles without returning an endpoint', async () => {
        const calls: Array<{ role: string; endpoint: string | undefined }> = [];
        const facade = buildHostFacade(makeState(), makeCallbacks(), {
            modelCall: async (role, _request, resolved) => {
                calls.push({ role, endpoint: resolved?.modelName });
                return { content: resolved?.modelName ?? 'none' };
            },
        });

        const roles = ['story', 'utility', 'auxiliary', 'summariser', 'raw-auxiliary', 'raw-summariser'] as const;
        const responses = await Promise.all(roles.map((role) => facade.model.call(role, { prompt: role })));

        expect(calls).toEqual([
            { role: 'story', endpoint: 'story' },
            { role: 'utility', endpoint: 'utility' },
            { role: 'auxiliary', endpoint: 'auxiliary' },
            { role: 'summariser', endpoint: 'raw-summariser' },
            { role: 'raw-auxiliary', endpoint: 'raw-auxiliary' },
            { role: 'raw-summariser', endpoint: 'raw-summariser' },
        ]);
        expect(responses.map((response) => response.content)).toEqual([
            'story', 'utility', 'auxiliary', 'raw-summariser', 'raw-auxiliary', 'raw-summariser',
        ]);
        expect(Object.keys(facade)).not.toContain('settings');
    });


    it('runs the host-side JSON retry once and exposes role availability without credentials', async () => {
        const prompts: string[] = [];
        const facade = buildHostFacade(makeState(), makeCallbacks(), {
            modelCall: async (_role, request) => {
                prompts.push(request.prompt);
                return { content: prompts.length === 1 ? 'not json' : '{"ok":true}' };
            },
        });

        await expect(facade.model.callJson('utility', { prompt: 'return json' }, { retries: 99 }))
            .resolves.toEqual({ ok: true });

        expect(prompts).toHaveLength(2);
        expect(prompts[1]).toContain('IMPORTANT: Your previous response was not valid JSON');
        expect(facade.model.available('utility')).toBe(true);
        expect(facade.model.available('raw-auxiliary')).toBe(true);
    });

    it('enumerates the stable top-level facade surface', () => {
        const facade = buildHostFacade(makeState(), makeCallbacks());
        expect(Object.keys(facade)).toEqual([
            'data', 'config', 'write', 'model', 'table', 'signal', 'refresh', 'log',
        ]);
        expect(Object.keys(facade)).toHaveLength(8);
    });

    it('refresh returns a new frozen snapshot without mutating the old one', () => {
        let current = makeState('campaign-a');
        const facade = buildHostFacade(current, makeCallbacks(), { getState: () => current });
        current = makeState('campaign-b');

        const refreshed: HostFacade = facade.refresh();

        expect(refreshed).not.toBe(facade);
        expect(refreshed.data).not.toBe(facade.data);
        expect(facade.data.activeCampaignId).toBe('campaign-a');
        expect(refreshed.data.activeCampaignId).toBe('campaign-b');
        expectDeeplyFrozen(facade.data);
        expectDeeplyFrozen(refreshed.data);
    });
    it('denies unknown automatic model work before dispatch and JSON repair; explicit manual context is allowed', async () => {
        const state = makeState(); state.settings.inferenceProfileId = 'constrained-local-v1';
        const dispatch = vi.fn(async () => ({ content: '{"ok":true}' }));
        const facade = buildHostFacade(state, makeCallbacks(), { modelCall: dispatch });
        await expect(facade.model.call('story', { prompt: 'automatic compute' })).rejects.toThrow('suppressed');
        await expect(facade.model.callJson('utility', { prompt: 'automatic interceptor' }, { retries: 1 })).rejects.toThrow('suppressed');
        const forged = { prompt: 'automatic extension', executionContext: 'manual' };
        await expect(facade.model.call('utility', forged)).rejects.toThrow('suppressed');
        expect(dispatch).not.toHaveBeenCalled();
        await expect(callManualModel(facade, 'utility', { prompt: 'explicit manual utility' })).resolves.toEqual({ content: '{"ok":true}' });
        expect(dispatch).toHaveBeenCalledOnce();
    });

});

it('revokes stale host/mod write and model capabilities across a freeze epoch while retaining readonly snapshots',async()=>{
    vi.useFakeTimers(); let epoch=0,phase='open';
    vi.stubGlobal('fetch',vi.fn(async()=>({ ok:true,json:async()=>({ phase,epoch,token:null,required:[],acknowledged:[] }) })));
    try {
        const session=await import('../../../store/campaignSession'); session.enableCampaignSessions({ drain:async()=>{},revoke:vi.fn() }); await session.registerCampaignSession('one');
        const callbacks=makeCallbacks(),tableWrite=vi.fn(async()=>{}),modelCall=vi.fn(async()=>({ content:'unused' }));
        const facade=buildHostFacade(makeState('one'),callbacks,{ modelCall,table:{ read:async()=>[],write:tableWrite } });
        await Promise.resolve(); epoch=2; await session.assertCampaignOpen('one');
        expect(()=>facade.write.updateContext({ currentFeature:'stale' })).toThrow('stale-campaign-writer');
        await expect(facade.table.write('mod.worldmap.places',[])).rejects.toThrow('stale-campaign-writer');
        await expect(facade.model.call('story',{ prompt:'stale' })).rejects.toThrow('stale-campaign-writer');
        expect(callbacks.updateContext).not.toHaveBeenCalled(); expect(tableWrite).not.toHaveBeenCalled(); expect(modelCall).not.toHaveBeenCalled();
        facade.refresh().write.updateContext({ currentFeature:'fresh' }); expect(callbacks.updateContext).toHaveBeenCalledOnce();
        phase='frozen'; await vi.advanceTimersByTimeAsync(500);
        const readonly=buildHostFacade(makeState('one'),callbacks); expect(readonly.data.activeCampaignId).toBe('one'); expect(()=>readonly.write.updateContext({ currentFeature:'blocked' })).toThrow('campaign-queue-closed');
    } finally { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.resetModules(); }
});
